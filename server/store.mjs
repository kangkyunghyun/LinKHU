import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { auditSchema, recorder, storage, verifyHistory } from "./audit.mjs";

const schema = readFileSync(new URL("../workers/promotions.sql", import.meta.url), "utf8") + `
CREATE TABLE rights_intake (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  generation TEXT NOT NULL CHECK(length(generation)=32 AND length(CAST(generation AS BLOB))=32 AND generation NOT GLOB '*[^0-9a-f]*')
) STRICT;
INSERT INTO rights_intake VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE rights_requests (
  id TEXT PRIMARY KEY NOT NULL,
  record_key TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  received INTEGER NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, sections TEXT NOT NULL,
  email TEXT NOT NULL, version TEXT NOT NULL, consent INTEGER NOT NULL, transfer INTEGER NOT NULL CHECK(transfer=1)
) STRICT;
CREATE TABLE originals (
  id TEXT PRIMARY KEY NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  record_key TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(16)))) CHECK(length(record_key)=32 AND record_key NOT GLOB '*[^0-9a-f]*'),
  image BLOB NOT NULL CHECK (typeof(image)='blob' AND length(image) BETWEEN 1 AND 2097152)
);`;

export function definitions(db, name = "main") {
  return JSON.stringify(db.prepare("SELECT sql FROM " + name + ".sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY name").all());
}

export function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function verify(db) {
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(schema);
    if (db.prepare("PRAGMA secure_delete").get().secure_delete !== 1
      || db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete"
      || db.prepare("PRAGMA temp_store").get().temp_store !== 2
      || definitions(db) !== definitions(expected)
      || db.prepare("PRAGMA foreign_key_check").get()
      || db.prepare("PRAGMA quick_check").get().quick_check !== "ok"
      || db.prepare("SELECT 1 FROM applications LEFT JOIN originals USING(id) WHERE originals.id IS NULL").get()
      || db.prepare(`SELECT 1 FROM applications a
        WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE application=a.id AND event='received')
          OR (a.state IN ('approved','rejected','withdrawn') AND NOT EXISTS
            (SELECT 1 FROM notifications WHERE application=a.id AND event=a.state))
          OR (a.state='withdrawn' AND NOT EXISTS
            (SELECT 1 FROM notifications WHERE application=a.id AND event='approved'))
          OR (SELECT count(*) FROM notifications WHERE application=a.id) !=
            CASE a.state WHEN 'received' THEN 1 WHEN 'reviewing' THEN 1 WHEN 'withdrawn' THEN 3 ELSE 2 END
        LIMIT 1`).get()
      || !db.prepare("SELECT 1 FROM rights_intake WHERE singleton=1").get()
      || !db.prepare("SELECT 1 FROM intake WHERE singleton=1").get()) throw Error("Invalid promotion database");
  } finally {
    expected.close();
  }
}

function database(db, changed, ensureReady) {
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      // Review decisions and notification claims/settlements each commit with their record.
      function execute(work) {
        ensureReady?.();
        if (!changed || sql.trimStart().startsWith("SELECT")) return work();
        return transaction(db, () => {
          const result = work();
          if (result && result.changes !== 0) changed();
          return result;
        });
      }
      return {
        bind: (...args) => ({
          first: () => execute(() => statement.get(...args)),
          all: () => execute(() => ({ results: statement.all(...args) })),
          run: () => execute(() => statement.run(...args)),
        }),
      };
    },
  };
}

export function verifyAudit(db, generation, name = "main", initialize = false) {
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec("ATTACH ':memory:' AS audit;" + auditSchema);
    if (!Number.isSafeInteger(generation) || generation < 0 || (initialize && generation !== 0)
      || db.prepare(`PRAGMA ${name}.user_version`).get().user_version !== generation
      || db.prepare(`PRAGMA ${name}.journal_mode`).get().journal_mode !== "delete"
      || definitions(db, name) !== definitions(expected, "audit")
      || db.prepare(`PRAGMA ${name}.integrity_check`).get().integrity_check !== "ok") throw Error();
    if (!initialize) return verifyHistory(db, name, generation);
  } catch {
    throw Error("Audit reconciliation required");
  } finally {
    expected.close();
  }
}

export function openStore(dir, initialize = false, config = {}) {
  const { paths, check } = storage(dir, initialize, config);
  const db = new DatabaseSync(paths[0]);
  let audit;
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA locking_mode=EXCLUSIVE");
    db.prepare("ATTACH DATABASE ? AS audit").run(paths[1]);
    for (const name of ["main", "audit"]) {
      db.exec(`PRAGMA ${name}.secure_delete=ON; PRAGMA ${name}.synchronous=FULL;
        PRAGMA ${name}.journal_mode=DELETE; PRAGMA ${name}.journal_size_limit=0`);
    }
    db.exec("BEGIN EXCLUSIVE");
    check(true);
    if (initialize) db.exec(schema + auditSchema);
    db.exec("COMMIT");
    if (db.prepare("PRAGMA audit.locking_mode").get().locking_mode !== "exclusive"
      || db.prepare("PRAGMA main.locking_mode").get().locking_mode !== "exclusive") throw Error("Exclusive access required");
    const generation = config.AUDIT_GENERATION ?? "0";
    if (String(Number(generation)) !== generation) throw Error("Invalid generation");
    verifyAudit(db, Number(generation), "audit", initialize);
    audit = recorder(db, check, config);
    const record = audit.begin(initialize ? "init" : config.COMMAND === "serve" ? "serve" : "check");
    try {
      verify(db);
    } catch (error) {
      record("error");
      throw error;
    }
    record("verified");
  } catch (error) {
    db.close();
    throw error;
  }

  const key = db.prepare("SELECT record_key FROM originals WHERE id=?");
  const targets = id => id ? [key.get(id)?.record_key].filter(Boolean) : [];
  function manual(task, id, work) {
    const record = audit.begin(task);
    let keys = [];
    try {
      return transaction(db, () => {
        keys = targets(id);
        const changed = work();
        if (changed && !keys.length) throw Error("Missing target");
        record(changed ? "changed" : "unchanged", keys);
        return changed;
      });
    } catch (error) {
      record("error", keys);
      throw error;
    }
  }

  return {
    db, deny: audit.deny, failure: audit.failure, ensureReady: audit.ensureReady,
    DB: database(db),
    async operator(peer, [, id, action, retry], work) {
      const task = retry ? (retry === "received" ? "retry-receipt" : "retry-decision") : action || (id ? "detail" : "list");
      const record = audit.begin(task, peer);
      let keys = [];
      try {
        keys = targets(id);
        if (keys.length) record("target", keys);
        const response = await work({
          DB: database(db, () => {
            if (!keys.length) throw Error("Missing target");
            record("change", keys);
          }, audit.ensureReady),
          recordList(ids) {
            keys = ids.map(id => key.get(id).record_key);
          },
        });
        if (id && response.ok && !keys.length) throw Error("Missing target");
        record(String(response.status), keys);
        return response;
      } catch (error) {
        record("error", keys);
        throw error;
      }
    },
    rightsGeneration() {
      const { generation } = db.prepare("SELECT generation FROM rights_intake WHERE singleton=1").get();
      if (!/^[a-f0-9]{32}$/.test(generation)) throw Error("Invalid generation");
      return generation;
    },
    receiveRights({ id, generation, kind, scope, sections, email, version, consent }) {
      audit.ensureReady();
      return transaction(db, () => {
        if (generation !== this.rightsGeneration()) return false;
        const values = [id, kind, scope, sections.join(", "), email, version, Number(consent)];
        const inserted = db.prepare(`INSERT INTO rights_requests
          (id,kind,scope,sections,email,version,consent,received,transfer)
          VALUES (?,?,?,?,?,?,?,?,1) ON CONFLICT(id) DO NOTHING`).run(...values, Date.now());
        return inserted.changes === 1 || !!db.prepare(`SELECT 1 FROM rights_requests
          WHERE id=? AND kind=? AND scope=? AND sections=? AND email=? AND version=? AND consent=?`).get(...values);
      });
    },
    manageRights(peer, action, key) {
      const record = audit.begin(action === "list" ? "rights-list" : "rights-erase", peer);
      try {
        return transaction(db, () => {
          if (action === "list") {
            const after = key ? db.prepare("SELECT rowid FROM rights_requests WHERE record_key=?").get(key)?.rowid : 0;
            if (after === undefined) {
              record("409");
              return new Response(null, { status: 409 });
            }
            const rows = db.prepare(`SELECT record_key,received,kind,scope,sections,email,version,consent,transfer FROM rights_requests
              WHERE rowid>? ORDER BY rowid LIMIT 20`).all(after);
            record("200", rows.map(row => row.record_key));
            return Response.json(rows);
          }
          const removed = db.prepare("DELETE FROM rights_requests WHERE record_key=?").run(key).changes;
          if (removed && db.prepare("UPDATE rights_intake SET generation=lower(hex(randomblob(16))) WHERE singleton=1").run().changes !== 1) {
            throw Error("Missing generation");
          }
          const status = removed ? 204 : 404;
          record(String(status), removed ? [key] : []);
          return new Response(null, { status });
        });
      } catch (error) {
        record("error");
        throw error;
      }
    },
    removeExpired(sql, ...args) {
      audit.ensureReady();
      return transaction(db, () => {
        const rows = db.prepare("SELECT id, record_key FROM originals JOIN applications USING(id) WHERE expires<=?").all(args[0]);
        const removed = db.prepare(sql + " RETURNING id").all(...args);
        if (removed.length) {
          const keys = new Map(rows.map(row => [row.id, row.record_key]));
          audit.expire(removed.map(({ id }) => {
            if (!keys.has(id)) throw Error("Missing target");
            return keys.get(id);
          }));
        }
      });
    },
    APPLICATIONS: {
      save(insert, id, bytes) {
        audit.ensureReady();
        // No await inside this transaction. Receipt creation belongs to the same INSERT.
        return transaction(db, () => {
          const row = insert.first();
          if (row) db.prepare("INSERT INTO originals(id,image) VALUES(?,?)").run(id, bytes);
          return row;
        });
      },
      get(id) {
        audit.ensureReady();
        return db.prepare(`SELECT image FROM originals JOIN applications USING(id)
          WHERE id=? AND expires>? AND restriction!='stopped'`).get(id, Date.now())?.image;
      },
    },
    invalidInput(task, peer) {
      audit.begin(task, peer)("invalid");
    },
    // Offline, single-case operations only. No network route or automatic release.
    restrict(id, received, next) {
      if (!["publication", "stopped"].includes(next)) return 0;
      return manual(next, id, () => db.prepare(`UPDATE applications SET restriction=? WHERE id=? AND received=?
        AND (restriction='none' OR (restriction='publication' AND ?='stopped'))`).run(next, id, received, next).changes);
    },
    erase(id, received) {
      return manual("erase", id, () => {
        verify(db);
        return db.prepare(`DELETE FROM applications WHERE id=? AND received=? AND restriction='stopped'
          AND NOT EXISTS (SELECT 1 FROM notifications WHERE application=applications.id AND state IN ('sending','unknown'))`)
          .run(id, received).changes;
      });
    },
  };
}
