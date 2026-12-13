import assert from "node:assert/strict";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import * as tarEsm from "tar/raw";

const require = createRequire(import.meta.url);
const tar = process.argv.includes("--commonjs") ? require("tar/raw") : tarEsm;
// Dependencies have already observed a writable descriptor during import.
// Protect the host's Buffer before using any archive operation.
Object.defineProperty(Buffer, "concat", { writable: false });
const root = await fs.mkdtemp(path.join(tmpdir(), "archive-runtime-"));
try {
  const payload = Buffer.alloc(192 * 1024);
  let seed = 123456789;
  for (let i = 0; i < payload.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    payload[i] = seed & 255;
  }
  await fs.writeFile(path.join(root, "payload"), payload);
  for (const sync of [true, false]) {
    const file = path.join(root, `${sync}.tgz`);
    const create = sync ? tar.createSync : tar.create;
    await create({ cwd: root, file, gzip: true, portable: true }, ["payload"]);
    const names = [];
    const list = sync ? tar.listSync : tar.list;
    await list({ file, onEntry: (entry) => names.push(entry.path) });
    assert.deepEqual(names, ["payload"]);
    const cwd = path.join(root, `out-${sync}`);
    await fs.mkdir(cwd);
    const extract = sync ? tar.extractSync : tar.extract;
    await extract({ file, cwd, strict: true });
    assert.deepEqual(await fs.readFile(path.join(cwd, "payload")), payload);
    assert.equal((await fs.readFile(file))[9], 255);
  }
  const file = path.join(root, "stream.tgz");
  const pack = new tar.Pack({ cwd: root, fs, gzip: true, portable: true });
  const packed = pipeline(pack, createWriteStream(file));
  pack.add("payload");
  pack.end();
  await packed;
  const contents = [];
  await tar.list({
    input: createReadStream(file, { highWaterMark: 4096 }),
    async onEntry(entry) {
      contents.push(Buffer.from(await entry.bytes()));
    },
  });
  assert.deepEqual(contents, [payload]);
  await fs.writeFile(path.join(root, "bad.tgz"), Buffer.from([31, 139, 0, 0, 0, 0, 0, 0]));
  assert.throws(() => tar.listSync({ file: path.join(root, "bad.tgz") }));
  await tar.list({ file, strict: true });
  console.log("archive round trip passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
