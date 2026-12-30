// Offline only. Approval and custody belong to an independent, current register.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditSchema, privateFile, recorder, storage } from "./audit.mjs";
import { definitions, openStore, transaction, verify, verifyAudit } from "./store.mjs";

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

// The independent register supplies one protected input per action. A local
// status or the age of a claim cannot establish that the sender has drained.
function unsettled(data) {
  return data.prepare(`SELECT count(*) FILTER (WHERE state='sending') sending,
    count(*) FILTER (WHERE state='unknown') unknown FROM notifications`).get();
}

function authorize(action, generation, last) {
  requireMatch(!process.stdin.isTTY);
  const input = JSON.parse(readFileSync(0, "utf8"));
  const a = input.approval;
  requireMatch(a.action === action && a.data === env.DATA_SHA256 && a.audit === env.AUDIT_SHA256
    && a.generation === generation && a.last === last
    && a.cleanShutdown === true && a.drained === true && a.isolated === true && a.exclusive === true
    && a.reconciled === true && a.authorized === true);
  return input;
}

function eraseUnsettled(generation) {
  const last = checkedNumber(env.AUDIT_LAST_SEQ);
  const { id, received, approval } = authorize("erase-unsettled", generation, last);
  requireMatch(typeof id === "string" && /^[a-f0-9]{64}$/.test(id) && Number.isSafeInteger(received)
    && approval.received === received && approval.purposeEnded === true
    && typeof approval.target === "string" && /^[a-f0-9]{32}$/.test(approval.target)
    && ["unconfirmed", "documented"].includes(approval.evidence));
  const store = openStore(env.DATA_DIR, false, { ...env, COMMAND: "check" });
  const { db } = store;
  try {
    // Opening the approved pair added exactly the two verification events.
    requireMatch(db.prepare("SELECT max(seq) last FROM audit.events").get().last === last + 2);
    const record = recorder(db, store.ensureReady, env).begin("erase-unsettled");
    let removed;
    try {
      const { sending, unknown } = unsettled(db);
      requireMatch(approval.sending === sending && approval.unknown === unknown);
      removed = transaction(db, () => {
        const result = db.prepare(`DELETE FROM applications WHERE id=? AND received=? AND restriction='stopped'
          AND EXISTS (SELECT 1 FROM originals WHERE id=applications.id AND record_key=?)
          AND EXISTS (SELECT 1 FROM notifications WHERE application=applications.id AND state IN ('sending','unknown'))`)
          .run(id, received, approval.target);
        if (!result.changes) record("unchanged");
        else record("erased-" + approval.evidence, [approval.target]);
        return result.changes;
      });
    } catch {
      record("error");
      throw Error();
    }
    requireMatch(removed === 1);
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
  if (command === "erase-unsettled") return eraseUnsettled(generation);
  requireMatch(command === "export" || command === "next");
  const dirs = [env.DATA_DIR, env.AUDIT_DIR, env.HANDOFF_DIR];
  if (command === "next") dirs.push(env.NEXT_AUDIT_DIR);
  separate(...dirs);
  const { paths, check } = storage(env.DATA_DIR, false, env);
  locked(paths[0], true, check, data => locked(paths[1], true, check, audit => {
    const last = current(audit, generation);
    const { sending, unknown } = unsettled(data);
    if (sending || unknown) {
      const { approval } = authorize(command, generation, last);
      requireMatch(approval.sending === sending && approval.unknown === unknown);
    }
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
