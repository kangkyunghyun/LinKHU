import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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

function requireClean(path) {
  folder(dirname(path));
  // Includes rollback, WAL and multi-file super-journals. Never open the original for recovery.
  if (readdirSync(dirname(path)).some(entry => entry.startsWith(basename(path) + "-"))) {
    throw Error("Offline reconciliation required");
  }
}

export function privateFile(path, init, approved) {
  requireClean(path);
  if (init) closeSync(openSync(path, "wx", 0o600));
  const old = identity(path);
  if (!init && (!old.size || digest(path) !== approved)) throw Error("Unconfirmed database");
  return (startup = false) => {
    folder(dirname(path));
    const now = identity(path);
    if (now.dev !== old.dev || now.ino !== old.ino || (!startup && !now.size) || (startup && now.ctimeNs !== old.ctimeNs)) {
      throw Error("Database replaced");
    }
  };
}

export function separate(...dirs) {
  const paths = dirs.map(dir => {
    const canonical = resolve(dir);
    if (!isAbsolute(dir) || realpathSync.native(dir) !== canonical) throw Error("Private storage required");
    return canonical;
  });
  // In both directions, distinct trees must leave the starting directory.
  for (const [i, from] of paths.entries()) {
    if (paths.some((to, j) => i !== j && relative(from, to).split(sep)[0] !== "..")) {
      throw Error("Separate storage required");
    }
  }
}

// Compare with independently approved, quiescent files. Never auto-pin a restored pair.
export function storage(dir, init, config, ...destinations) {
  const { AUDIT_DIR: audit, OPERATOR_ID: actor, CLI_IP: peer, AUDIT_YEARS: years } = config;
  if (!/^op-[a-z0-9]{1,32}$/.test(actor) || !isIP(peer) || peer.includes("%") || !["1", "2"].includes(years)) {
    throw Error("Operator configuration required");
  }
  separate(dir, audit, ...destinations);
  const paths = [join(dir, "intake.sqlite"), join(audit, "audit.sqlite")];
  if (init) {
    paths.forEach(requireClean);
    if (paths.some(path => lstatSync(path, { throwIfNoEntry: false }))) throw Error("Already initialized");
  }
  const approved = [config.DATA_SHA256, config.AUDIT_SHA256];
  const guards = paths.map((path, i) => privateFile(path, init, approved[i]));
  function check(startup = false) {
    guards.forEach(guard => guard(startup));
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

function validOperation(rows) {
  const first = rows[0];
  const { task, actor, peer } = first;
  const { outcome, targets } = rows.at(-1);
  const keys = JSON.parse(targets);
  if (!Array.isArray(keys) || JSON.stringify(keys) !== targets || new Set(keys).size !== keys.length
    || !keys.every(key => typeof key === "string" && /^[a-f0-9]{32}$/.test(key))) return false;
  if (task === "expire") return rows.length === 1 && actor === null && peer === null && outcome === "removed" && keys.length > 0;
  if (!isIP(peer) || peer.includes("%")) return false;
  if (task === "auth") return rows.length === 1 && actor === null && !keys.length && ["401", "403"].includes(outcome);
  if (!/^op-[a-z0-9]{1,32}$/.test(actor) || first.outcome !== "start" || first.targets !== "[]" || rows.length < 2
    || rows.some((r, i) => r.task !== task || r.actor !== actor || r.peer !== peer
      || r.years !== first.years || (i && r.at < rows[i - 1].at))) return false;

  const pair = rows.length === 2;
  switch (task) {
    case "init": case "serve": case "check":
      return pair && first.seq + 1 === rows[1].seq && !keys.length && outcome === "verified" && (task !== "init" || first.seq === 1);
    case "erase-unsettled":
      return pair && (["erased-unconfirmed", "erased-documented"].includes(outcome) ? keys.length === 1
        : ["unchanged", "error"].includes(outcome) && !keys.length);
    case "publication": case "stopped": case "erase":
      return pair && (outcome === "changed" ? keys.length === 1 : outcome === "invalid" ? !keys.length
        : ["unchanged", "error"].includes(outcome) && keys.length <= 1);
    case "rights-request": return pair && !keys.length && outcome === "invalid";
    case "rights-list": return pair && (outcome === "200" ? keys.length <= 20 : !keys.length && ["409", "error"].includes(outcome));
    case "rights-erase": return pair && (outcome === "204" ? keys.length === 1 : !keys.length && ["404", "error"].includes(outcome));
    case "list": return pair && (["200", "error"].includes(outcome) || !keys.length && ["405", "413", "503"].includes(outcome));
  }

  // A decision, a mail claim and its settlement can each commit a change.
  const read = ["detail", "image"].includes(task);
  const retry = ["retry-receipt", "retry-decision"].includes(task);
  if (!read && !retry && !["review", "approve", "reject", "withdraw"].includes(task)) return false;
  if (!keys.length) return pair && ["404", "405", "413", "503", "error"].includes(outcome);
  if (keys.length !== 1 || pair || rows.slice(1, -1).some((r, i) =>
    r.targets !== targets || r.outcome !== (i ? "change" : "target"))) return false;
  const changes = rows.length - 3;
  if (changes > (read ? 0 : task === "review" ? 1 : retry ? 2 : 3)) return false;
  if (["404", "error"].includes(outcome)) return true;
  if (["405", "413"].includes(outcome)) return !changes;
  if (outcome === "503") return !changes || retry;
  if (read) return outcome === "200";
  if (outcome === "409") return !changes || retry;
  if (outcome === "400") return !changes && ["approve", "reject"].includes(task);
  if (outcome === "415") return !changes && task === "approve";
  return changes > 0 && (outcome === "204" || retry && outcome === "502");
}

export function verifyHistory(db, name, generation) {
  const table = name + ".events";
  const { n, lo, hi } = db.prepare(`SELECT count(*) n,min(seq) lo,max(seq) hi FROM ${table}`).get();
  const initial = db.prepare(`SELECT task,outcome,operation FROM ${table} ORDER BY seq LIMIT 2`).all();
  if (lo !== 1 || hi !== n || initial[0].task !== (generation ? "check" : "init")
    || initial[1]?.operation !== initial[0].operation || initial[1].outcome !== "verified") throw Error("Invalid start");
  // The operation index orders ties by rowid (seq). Parallel work can finish out of order.
  let group = [];
  for (const row of db.prepare(`SELECT *,
    CASE retain_until WHEN unixepoch(at,'unixepoch','+1 year') THEN 1 WHEN unixepoch(at,'unixepoch','+2 years') THEN 2 END AS years,
    at>unixepoch() OR retain_until<=unixepoch() OR instr(operation||task||outcome||targets||
      coalesce(actor,'')||coalesce(peer,''),char(0)) AS invalid
    FROM ${table} INDEXED BY by_operation ORDER BY operation,seq`).iterate()) {
    if (group.length && row.operation !== group[0].operation) {
      if (!validOperation(group)) throw Error("Invalid operation");
      group = [];
    }
    if (group.length >= 6 || !row.years || row.invalid || row.at <= 0
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.operation)) throw Error("Invalid event");
    group.push(row);
  }
  if (!validOperation(group)) throw Error("Invalid operation");
  return n;
}
