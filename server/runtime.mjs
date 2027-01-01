import { fstatSync, lstatSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const root = "/state";
const digest = /^[a-f0-9]{64}$/;
const identifier = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function requireValid(ok) {
  if (!ok) throw Error("Runtime refused");
}

export function approval(input, command, uid, volume) {
  requireValid(identifier.test(uid) && digest.test(volume) && input.endsWith("\n"));
  const [action, pod, marker, data, audit, ...target] = input.slice(0, -1).split(" ");
  requireValid(action === command && pod === uid && marker === volume && digest.test(data)
    && digest.test(audit) && data !== audit && !input.slice(0, -1).includes("\n"));
  if (["serve", "check"].includes(command)) requireValid(!target.length);
  else {
    requireValid(["publication", "stopped", "erase"].includes(command) && target.length === 2
      && digest.test(target[0]) && /^[1-9][0-9]*$/.test(target[1]) && Number.isSafeInteger(Number(target[1])));
  }
  return { data, audit, target: target.length ? { id: target[0], received: Number(target[1]) } : undefined };
}

export async function readOnce(stream, limit = 60000) {
  requireValid(!stream.isTTY);
  const end = performance.now() + limit;
  const timer = setTimeout(() => stream.destroy(Error("Expired")), limit);
  try {
    let input = "";
    for await (const bytes of stream) {
      requireValid(input.length + bytes.length <= 384);
      input += bytes.toString("latin1");
    }
    requireValid(performance.now() < end);
    return input;
  } finally {
    clearTimeout(timer);
  }
}

function mounted() {
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  const state = mounts.filter(parts => parts[4] === root || parts[4].startsWith(root + "/"));
  requireValid(state.length === 1 && state[0][4] === root && state[0][5].split(",").includes("rw"));
  const dir = lstatSync(root);
  const lock = fstatSync(3);
  requireValid(dir.isDirectory() && dir.uid === 0 && !(dir.mode & 0o022) && dir.dev !== lstatSync("/").dev
    && lock.dev === dir.dev && lock.ino === dir.ino
    && /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(readFileSync("/proc/self/fdinfo/3", "utf8")));
  const marker = root + "/volume-id";
  const file = lstatSync(marker);
  requireValid(file.isFile() && file.uid === 0 && file.nlink === 1 && !(file.mode & 0o222) && file.size === 65);
  const value = readFileSync(marker, "latin1");
  requireValid(value.endsWith("\n") && digest.test(value.slice(0, -1)));
  return value.slice(0, -1);
}

async function main() {
  const env = process.env;
  const command = process.argv[2];
  requireValid(process.getuid() === 10001 && process.argv.length === 3 && !("DATA_SHA256" in env)
    && !("AUDIT_SHA256" in env) && !("NODE_OPTIONS" in env));
  const volume = mounted();
  const approved = approval(await readOnce(process.stdin), command, env.POD_UID, volume);
  requireValid(mounted() === volume);
  const { run } = await import("./service.mjs");
  await run(approved.target, { ...env, DATA_DIR: root + "/data", AUDIT_DIR: root + "/audit",
    DATA_SHA256: approved.data, AUDIT_SHA256: approved.audit, RIGHTS_ENABLED: "false", PROMOTIONS_ENABLED: "false",
    RESEND_API_KEY: "", MAIL_FROM: "" });
}

if (import.meta.main) main().catch(() => {
  process.stderr.write("Runtime refused.\n");
  process.exit(1);
});
