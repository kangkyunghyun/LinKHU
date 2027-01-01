const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");

const uid = "11111111-1111-4111-8111-111111111111";
const marker = "c".repeat(64);
const data = "a".repeat(64);
const audit = "b".repeat(64);
const record = `check ${uid} ${marker} ${data} ${audit}\n`;

test("manual approval binds one command, pod, volume and complete pair", async () => {
  const { approval } = await import("../server/runtime.mjs");
  const parse = line => approval(line, "check", uid, marker);
  assert.deepEqual(parse(record), { data, audit, target: undefined });
  for (const line of ["", record.trim(), record + record, record + " ", record.replace(data, audit),
    record.replace(uid, uid.slice(1)), record.replace(marker, data), record.replace(audit, "x"),
    record.replace("check", "serve"), record.replace("\n", "\r\n")]) assert.throws(() => parse(line));
  for (const cmd of ["init", "publication", "stopped", "erase"]) {
    const line = record.replace("check", cmd);
    assert.throws(() => approval(line, cmd, uid, marker));
    if (cmd === "init") continue;
    const target = line.trim() + " " + data + " 123\n";
    assert.deepEqual(approval(target, cmd, uid, marker).target, { id: data, received: 123 });
    assert.throws(() => approval(target.replace("123", "9007199254740992"), cmd, uid, marker));
  }
});

test("manual approval waits for EOF, rejects terminals, overflow and late completion", async () => {
  const { readOnce } = await import("../server/runtime.mjs");
  await assert.rejects(readOnce({ isTTY: true }));
  const waiting = new PassThrough();
  waiting.write(record);
  await assert.rejects(readOnce(waiting, 20));
  await assert.rejects(readOnce(new PassThrough().end(Buffer.alloc(385))));
  const split = new PassThrough();
  split.write(record.slice(0, 8));
  split.end(record.slice(8));
  assert.equal(await readOnce(split), record);
});
