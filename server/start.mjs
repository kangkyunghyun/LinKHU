import { lstatSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { isIP } from "node:net";
import { createApp, listener, openStore } from "./direct.mjs";

// Replace only in a separately reviewed release. Configuration alone cannot enable mail or intake.
const approvedNotice = null;

async function serve(store, config) {
  if (!isIP(config.BIND_IP) || process.getuid() === 0 || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw Error("Unsafe listener");
  }
  const app = await createApp(store, config, approvedNotice);
  const key = lstatSync(config.TLS_KEY);
  if (!key.isFile() || key.uid !== process.getuid() || (key.mode & 0o077)) throw Error("Private key required");
  const server = createServer({
    key: readFileSync(config.TLS_KEY), cert: readFileSync(config.TLS_CERT), minVersion: "TLSv1.2",
    requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 16384,
  }, listener(app));
  server.maxConnections = 32;
  server.setTimeout(30000);
  let stopping = false;
  const timer = setInterval(() => app.expire().catch(() => stop(1)), 60000);
  function stop(code) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    process.exitCode = code;
    server.close(() => store.db.close());
  }
  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));
  server.on("error", () => stop(1));
  server.listen(Number(app.origin.port || 443), config.BIND_IP);
}

async function run() {
  process.umask(0o077);
  const command = process.argv[2];
  const store = openStore(process.env.DATA_DIR, command === "init");
  try {
    if (command === "serve") return await serve(store, process.env);
    if (command !== "init" && command !== "check") {
      if (!["publication", "stopped", "erase"].includes(command)) throw Error();
      // The identifier and timestamp never appear in the command line.
      const { id, received } = JSON.parse(readFileSync(0, "utf8"));
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(received)) throw Error();
      const changed = command === "erase" ? store.erase(id, received) : store.restrict(id, received, command);
      if (changed !== 1) throw Error();
    }
  } finally {
    if (command !== "serve") store.db.close();
  }
}

run().catch(() => {
  process.exitCode = 1;
  process.stderr.write("Promotion service unavailable.\n");
});
