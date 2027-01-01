import { run } from "./service.mjs";

run().catch(() => {
  process.exitCode = 1;
  process.stderr.write("Promotion service unavailable.\n");
});
