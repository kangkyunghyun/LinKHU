import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

export const auditSchema = `
CREATE TABLE audit.events (
  seq INTEGER PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL, retain_until INTEGER NOT NULL,
  actor TEXT, peer TEXT, task TEXT NOT NULL, outcome TEXT NOT NULL, targets TEXT NOT NULL
) STRICT;
CREATE INDEX audit.by_operation ON events(operation);
CREATE TRIGGER audit.no_edit BEFORE UPDATE ON events BEGIN SELECT raise(ABORT,'append only'); END;
CREATE TRIGGER audit.no_delete BEFORE DELETE ON events BEGIN SELECT raise(ABORT,'append only'); END;`;

function digest(path) {
  const hash = createHash("sha256");
  const bytes = Buffer.alloc(65536);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    let size;
    while ((size = readSync(fd, bytes))) hash.update(bytes.subarray(0, size));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function folder(dir) {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.uid !== process.getuid()
    || (stat.mode & 0o777) !== 0o700) throw Error("Private storage required");
}

function identity(path) {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid()) || (file.mode & 0o777n) !== 0o600n) {
    throw Error("Private database required");
  }
  return file;
}

// Compare with independently approved, quiescent files. Never auto-pin a restored pair.
export function storage(dir, init, config) {
  const { AUDIT_DIR: audit, OPERATOR_ID: actor, CLI_IP: peer, AUDIT_YEARS: years } = config;
  if (!/^op-[a-z0-9]{1,32}$/.test(actor) || !isIP(peer) || peer.includes("%") || !["1", "2"].includes(years)
    || !audit || dir === audit || audit.startsWith(dir + "/") || dir.startsWith(audit + "/")) throw Error("Operator configuration required");
  folder(dir);
  folder(audit);
  const paths = [join(dir, "intake.sqlite"), join(audit, "audit.sqlite")];
  const approved = [config.DATA_SHA256, config.AUDIT_SHA256];
  for (const path of paths) {
    if ((init && existsSync(path)) || ["-journal", "-wal", "-shm"].some(suffix => existsSync(path + suffix))) {
      throw Error("Offline reconciliation required");
    }
  }
  const files = paths.map((path, i) => {
    if (init) closeSync(openSync(path, "wx", 0o600));
    const file = identity(path);
    if (!init && (!file.size || digest(path) !== approved[i])) throw Error("Unconfirmed database");
    return file;
  });
  function check(startup = false) {
    folder(dir);
    folder(audit);
    paths.forEach((path, i) => {
      const now = identity(path);
      const old = files[i];
      if (now.dev !== old.dev || now.ino !== old.ino || (!startup && !now.size) || (startup && now.ctimeNs !== old.ctimeNs)) {
        throw Error("Database replaced");
      }
    });
  }
  return { paths, check };
}

export function recorder(db, check, config) {
  const failure = new AbortController();
  const insert = db.prepare(`INSERT INTO audit.events(operation,at,retain_until,actor,peer,task,outcome,targets)
    VALUES (?,unixepoch(),unixepoch('now',?),?,?,?,?,?)`);
  const retention = "+" + config.AUDIT_YEARS + " years";
  const operator = config.OPERATOR_ID;
  const cli = config.CLI_IP;
  function guard(write) {
    if (failure.signal.aborted) throw Error("Audit stopped");
    try {
      check();
      if (write && write().changes !== 1) throw Error();
    } catch {
      failure.abort();
      throw Error("Audit unavailable");
    }
  }
  function append(operation, actor, peer, task, outcome, targets) {
    guard(() => insert.run(operation, retention, actor, peer, task, outcome, JSON.stringify(targets)));
  }
  return {
    failure: failure.signal,
    ensureReady: () => guard(),
    deny(peer, status) {
      append(randomUUID(), null, peer, "auth", String(status), []);
    },
    expire(keys) {
      append(randomUUID(), null, null, "expire", "removed", keys);
    },
    begin(task, peer = cli) {
      const operation = randomUUID();
      const record = (outcome, targets = []) => append(operation, operator, peer, task, outcome, targets);
      record("start");
      return record;
    },
  };
}
