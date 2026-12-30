import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const schema = readFileSync(new URL("../workers/promotions.sql", import.meta.url), "utf8") + `
CREATE TABLE originals (
  id TEXT PRIMARY KEY NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  image BLOB NOT NULL CHECK (typeof(image)='blob' AND length(image) BETWEEN 1 AND 2097152)
);`;

function definitions(db) {
  return JSON.stringify(db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY name").all());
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

export function openStore(dir, initialize = false) {
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || realpathSync(dir) !== dir || folder.uid !== process.getuid()
    || (folder.mode & 0o777) !== 0o700) throw Error("Private storage required");
  const path = join(dir, "intake.sqlite");
  if (initialize) closeSync(openSync(path, "wx", 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || file.uid !== folder.uid || (file.mode & 0o777) !== 0o600) {
    throw Error("Private database required");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA journal_mode=DELETE");
    if (initialize) transaction(db, () => db.exec(schema));
    verify(db);
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    db,
    DB: {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          bind: (...args) => ({
            first: () => statement.get(...args),
            all: () => ({ results: statement.all(...args) }),
            run: () => statement.run(...args),
          }),
        };
      },
    },
    APPLICATIONS: {
      save(insert, id, bytes) {
        // No await inside this transaction. Receipt creation belongs to the same INSERT.
        return transaction(db, () => {
          const row = insert.first();
          if (row) db.prepare("INSERT INTO originals(id,image) VALUES(?,?)").run(id, bytes);
          return row;
        });
      },
      get(id) {
        return db.prepare(`SELECT image FROM originals JOIN applications USING(id)
          WHERE id=? AND expires>? AND restriction!='stopped'`).get(id, Date.now())?.image;
      },
    },
    // Offline, single-case operations only. No network route or automatic release.
    restrict(id, received, next) {
      if (!["publication", "stopped"].includes(next)) return 0;
      return db.prepare(`UPDATE applications SET restriction=? WHERE id=? AND received=?
        AND (restriction='none' OR (restriction='publication' AND ?='stopped'))`).run(next, id, received, next).changes;
    },
    erase(id, received) {
      return transaction(db, () => {
        verify(db);
        return db.prepare(`DELETE FROM applications WHERE id=? AND received=? AND restriction='stopped'
          AND NOT EXISTS (SELECT 1 FROM notifications WHERE application=applications.id AND state IN ('sending','unknown'))`)
          .run(id, received).changes;
      });
    },
  };
}
