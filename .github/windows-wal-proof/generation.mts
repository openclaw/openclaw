import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, mkdirSync, openSync, readSync, rmSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { readUpdateDatabaseGeneration } from "../../../src/infra/update-database-generations.js";

const script = fileURLToPath(new URL("./205701-wal-fixture.mjs", import.meta.url));
const root = mkdtempSync(fileURLToPath(new URL("./generation-rehearsal-", import.meta.url)));
const database = join(root, "proof.sqlite");
const staging = join(root, "staging");
mkdirSync(staging);
let holder;
try {
  const seed = spawnSync(process.execPath, [script, "seed", database], { encoding: "utf8" });
  assert.equal(seed.status, 0, seed.stderr);
  holder = spawn(process.execPath, [script, "hold", database], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(holder, "exit");
  const lines = createInterface({ input: holder.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  const ready = await iterator.next();
  assert.equal(ready.done, false);
  const receipt = JSON.parse(ready.value);
  assert.equal(receipt.lockMode, "exclusive");
  assert(receipt.walBytes > 32 && receipt.mainBytes > 0x40000000);
  assert.equal(process.platform, "win32", "native proof is Windows only");
  const fd = openSync(database, "r");
  try {
    assert.throws(() => readSync(fd, Buffer.alloc(512), 0, 512, 0x40000000), { code: "EBUSY" });
  } finally { closeSync(fd); }
  let snapshotChecks = 0;
  const observed = readUpdateDatabaseGeneration(database, (image) => {
    using db = new DatabaseSync(image, { readOnly: true });
    assert.equal(db.prepare("SELECT marker FROM proof").get()?.marker, "retained-WAL-205701");
    snapshotChecks++;
  }, { stagingRoot: staging, accept: () => false });
  assert(observed.generation && snapshotChecks === 1);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, mainBytes: receipt.mainBytes, walBytes: receipt.walBytes, lockMode: receipt.lockMode, rawLockedRead: "EBUSY", generationObserved: true, privateSnapshotMarker: true }));
  holder.stdin.end();
  const [code] = await closed;
  assert.equal(code, 0);
  const validate = spawnSync(process.execPath, [script, "inspect", database], { encoding: "utf8" });
  assert.equal(validate.status, 0, validate.stderr);
  console.log(validate.stdout.trim());
} finally {
  if (holder && holder.exitCode === null && holder.signalCode === null) {
    holder.stdin.end();
    await once(holder, "exit");
  }
  rmSync(root, { recursive: true });
}
