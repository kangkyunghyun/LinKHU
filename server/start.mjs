import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createApp, internalAddress, listener, openStore } from "./direct.mjs";

// Replace only in a separately reviewed release. Configuration alone cannot enable mail or intake.
const approvedNotice = null;

async function serve(store, config) {
  const port = Number(config.INTERNAL_PORT);
  if (!internalAddress(config.BIND_IP) || config.BIND_IP === config.TRAEFIK_IP
    || !internalAddress(config.TRAEFIK_IP) || !Number.isInteger(port) || port < 1024 || port > 65535
    || process.getuid() === 0 || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw Error("Unsafe listener");
  const app = await createApp(store, config, approvedNotice);
  const handle = listener(app, config.TRAEFIK_IP);
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 16384 }, handle);
  server.maxConnections = 32;
  server.setTimeout(30000);
  let stopping = false;
  const timer = setInterval(() => app.expire().catch(() => stop(1)), 60000);
  function stop(code) {
    if (code && !process.exitCode) {
      process.exitCode = code;
      process.stderr.write("Promotion service unavailable.\n");
    }
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    // A disconnected socket may still own an in-flight provider request.
    const deadline = setTimeout(() => process.exit(1), 45000);
    const drained = handle.drain();
    server.close(async () => {
      await drained;
      store.db.close();
      clearTimeout(deadline);
    });
  }
  // Finish registering the current handler before draining its work.
  store.failure.addEventListener("abort", () => queueMicrotask(() => stop(1)), { once: true });
  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));
  server.on("error", () => stop(1));
  server.listen(port, config.BIND_IP);
}

async function run() {
  process.umask(0o077);
  const command = process.argv[2];
  if (!["serve", "init", "check", "publication", "stopped", "erase"].includes(command)) throw Error();
  const store = openStore(process.env.DATA_DIR, command === "init", { ...process.env, COMMAND: command });
  try {
    if (command === "serve") return await serve(store, process.env);
    if (command !== "init" && command !== "check") {
      // The identifier and timestamp never appear in the command line.
      let id, received;
      try {
        ({ id, received } = JSON.parse(readFileSync(0, "utf8")));
        if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(received)) throw Error();
      } catch {
        store.invalidInput(command);
        throw Error();
      }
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
