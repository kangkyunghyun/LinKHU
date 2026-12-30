// Offline only. Approval and custody belong to an independent, current register.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { auditSchema, privateFile, recorder, storage } from "./audit.mjs";
import { definitions, verify, verifyAudit } from "./store.mjs";

const env = process.env;
const archiveSchema = `CREATE TABLE retained (
  generation INTEGER NOT NULL, seq INTEGER NOT NULL, operation TEXT NOT NULL, at INTEGER NOT NULL,
  retain_until INTEGER NOT NULL, actor TEXT, peer TEXT, task TEXT NOT NULL, outcome TEXT NOT NULL, targets TEXT NOT NULL,
  PRIMARY KEY(generation,seq)
) STRICT, WITHOUT ROWID;`;

function requireMatch(ok) {
  if (!ok) throw Error("Reconciliation required");
}

function checkedNumber(text) {
  const value = Number(text);
  requireMatch(String(value) === text && Number.isSafeInteger(value) && value >= 0);
  return value;
}

function separate(...dirs) {
  for (const [i, dir] of dirs.entries()) {
    requireMatch(dirs.slice(i + 1).every(other => dir !== other && !dir.startsWith(other + "/") && !other.startsWith(dir + "/")));
  }
}

function locked(file, readOnly, check, work) {
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec("PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL");
    db.exec(readOnly ? "BEGIN" : "BEGIN EXCLUSIVE");
    requireMatch(db.prepare("PRAGMA journal_mode").get().journal_mode === "delete");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    check(true);
    work(db);
    db.exec("COMMIT");
    check(readOnly);
  } finally {
    // Closing rolls back uncommitted work. Never discard a journal on failure.
    db.close();
  }
}

function archive(command, work) {
  const file = join(env.ARCHIVE_DIR, "archive.sqlite");
  const init = command === "init-archive";
  if (init) requireMatch(env.ARCHIVE_NEXT === "0" && !env.ARCHIVE_SHA256);
  const check = privateFile(file, init, env.ARCHIVE_SHA256);
  locked(file, false, check, db => {
    if (init) db.exec(archiveSchema);
    const expected = new DatabaseSync(":memory:");
    try {
      expected.exec(archiveSchema);
      requireMatch(definitions(db) === definitions(expected)
        && db.prepare("PRAGMA secure_delete").get().secure_delete === 1
        && db.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
    } finally {
      expected.close();
    }
    // The next generation survives removal of the last retained row.
    const next = db.prepare("PRAGMA user_version").get().user_version;
    if (!init) requireMatch(checkedNumber(env.ARCHIVE_NEXT) === next);
    if (command === "purge") db.exec("DELETE FROM retained WHERE retain_until<=unixepoch()");
    if (command === "receive") work(db, next);
  });
}

function copyRows(source, dest, generation, replay = false) {
  const packet = generation === undefined;
  const write = !replay && dest.prepare(packet ? "INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)"
    : "INSERT INTO retained VALUES(?,?,?,?,?,?,?,?,?,?)");
  const read = dest.prepare(packet ? "SELECT * FROM events WHERE seq=?"
    : "SELECT * FROM retained WHERE generation=? AND seq=?");
  const prefix = packet ? [] : [generation];
  for (const row of source.prepare("SELECT * FROM events ORDER BY seq").iterate()) {
    const values = [...prefix, ...Object.values(row)];
    if (!replay) requireMatch(write.run(...values).changes === 1);
    const stored = Object.values(read.get(...prefix, row.seq));
    requireMatch(stored.length === values.length && stored.every((v, i) => v === values[i]));
  }
}

function current(db, generation) {
  const count = verifyAudit(db, generation);
  requireMatch(checkedNumber(env.AUDIT_LAST_SEQ) === count);
  return count;
}

function withPacket(generation, work) {
  const file = join(env.HANDOFF_DIR, "events.sqlite");
  const check = privateFile(file, false, env.HANDOFF_SHA256);
  locked(file, true, check, packet => {
    work(packet, current(packet, generation));
  });
}

function receive(generation) {
  separate(env.HANDOFF_DIR, env.ARCHIVE_DIR);
  withPacket(generation, (packet, count) => {
    archive("receive", (db, next) => {
      requireMatch(generation === next || generation === next - 1);
      const replay = generation < next;
      const size = db.prepare("SELECT count(*) n FROM retained WHERE generation=?").get(generation).n;
      requireMatch(size === (replay ? count : 0));
      copyRows(packet, db, generation, replay);
      requireMatch(!db.prepare("SELECT 1 FROM retained WHERE generation=? AND retain_until<=unixepoch() LIMIT 1").get(generation));
      if (!replay) db.exec("PRAGMA user_version=" + (generation + 1));
    });
  });
}

function prepareNext(data, audit, generation) {
  // An external reviewer must bind the receipt, restore check and single use to this exact pair.
  const approval = JSON.parse(env.AUDIT_RELEASE);
  requireMatch(approval.data === env.DATA_SHA256 && approval.audit === env.AUDIT_SHA256
    && approval.generation === generation && approval.last === Number(env.AUDIT_LAST_SEQ)
    && /^[0-9a-f]{64}$/.test(approval.received) && approval.received === env.HANDOFF_SHA256
    && approval.restored === true && approval.authorized === true);
  withPacket(generation, packet => copyRows(audit, packet, undefined, true));
  const file = join(env.NEXT_AUDIT_DIR, "audit.sqlite");
  const check = privateFile(file, true);
  const db = new DatabaseSync(":memory:");
  try {
    db.prepare("ATTACH DATABASE ? AS audit").run(file);
    db.exec("PRAGMA audit.synchronous=FULL; BEGIN EXCLUSIVE");
    check(true);
    db.exec(auditSchema + "PRAGMA audit.user_version=" + (generation + 1));
    const record = recorder(db, () => check(true), env).begin("check");
    verify(data);
    record("verified");
    requireMatch(verifyAudit(db, generation + 1, "audit") === 2);
    db.exec("COMMIT");
    check();
  } finally {
    db.close();
  }
}

function run(command) {
  process.umask(0o077);
  requireMatch(process.argv.length === 3);
  if (command === "init-archive" || command === "purge") return archive(command);
  const generation = checkedNumber(env.AUDIT_GENERATION);
  requireMatch(generation < 2147483647);
  if (command === "receive") return receive(generation);
  requireMatch(command === "export" || command === "next");
  const dirs = [env.DATA_DIR, env.AUDIT_DIR, env.HANDOFF_DIR];
  if (command === "next") dirs.push(env.NEXT_AUDIT_DIR);
  separate(...dirs);
  const { paths, check } = storage(env.DATA_DIR, false, env);
  locked(paths[0], true, check, data => locked(paths[1], true, check, audit => {
    current(audit, generation);
    requireMatch(!data.prepare("SELECT 1 FROM notifications WHERE state IN ('sending','unknown') LIMIT 1").get());
    if (command === "next") return prepareNext(data, audit, generation);
    verify(data);
    const file = join(env.HANDOFF_DIR, "events.sqlite");
    locked(file, false, privateFile(file, true), packet => {
      packet.exec(auditSchema.replaceAll("audit.", "") + "PRAGMA user_version=" + generation);
      copyRows(audit, packet);
      current(packet, generation);
    });
  }));
}

try {
  run(process.argv[2]);
} catch {
  process.stderr.write("Audit reconciliation required.\n");
  process.exitCode = 1;
}
