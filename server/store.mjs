import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { auditSchema, recorder, storage } from "./audit.mjs";

const schema = readFileSync(new URL("../workers/promotions.sql", import.meta.url), "utf8") + `
CREATE TABLE originals (
  id TEXT PRIMARY KEY NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  record_key TEXT UNIQUE NOT NULL DEFAULT (lower(hex(randomblob(16)))) CHECK(length(record_key)=32 AND record_key NOT GLOB '*[^0-9a-f]*'),
  image BLOB NOT NULL CHECK (typeof(image)='blob' AND length(image) BETWEEN 1 AND 2097152)
);`;

function definitions(db, name = "main") {
  return JSON.stringify(db.prepare("SELECT sql FROM " + name + ".sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY name").all());
}

function transaction(db, work) {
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

function verify(db) {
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

function verifyAudit(db, initialize) {
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec("ATTACH ':memory:' AS audit;" + auditSchema);
    if ((!initialize && !db.prepare("SELECT 1 FROM audit.events LIMIT 1").get())
      || db.prepare("PRAGMA audit.journal_mode").get().journal_mode !== "delete"
      || db.prepare("PRAGMA audit.locking_mode").get().locking_mode !== "exclusive"
      || db.prepare("PRAGMA main.locking_mode").get().locking_mode !== "exclusive"
      || definitions(db, "audit") !== definitions(expected, "audit")
      || db.prepare("PRAGMA audit.quick_check").get().quick_check !== "ok"
      || db.prepare(`SELECT 1 FROM audit.events e WHERE outcome='start' AND NOT EXISTS
        (SELECT 1 FROM audit.events r WHERE r.operation=e.operation AND r.outcome NOT IN ('start','target','change')) LIMIT 1`).get()) {
      throw Error("Audit reconciliation required");
    }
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
    verifyAudit(db, initialize);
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
    invalidInput(task) {
      audit.begin(task)("invalid");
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
