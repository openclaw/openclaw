import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectNpmPackInventory } from "../lib/npm-pack-inventory.mts";

const fixture = process.argv[2] ?? "payload";
if (fixture !== "payload" && fixture !== "files") {
  throw new Error("Expected payload or files");
}
const fixtureRoot = process.argv[3];
const prepareOnly = process.argv[4] === "--prepare";
const root = fixtureRoot
  ? path.resolve(fixtureRoot)
  : fs.mkdtempSync(path.join(os.tmpdir(), "npm-inventory-measure-"));
const count = fixture === "payload" ? 1024 : 8192;
const size = fixture === "payload" ? 131072 : 128;
try {
  if (!fixtureRoot || prepareOnly) {
    if (fixtureRoot) {
      fs.mkdirSync(root);
    }
    const payload = path.join(root, "payload");
    fs.mkdirSync(payload);
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "ci-inventory-fixture", version: "1.0.0", files: ["payload"] }),
    );
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < bytes.length; offset += 32) {
      createHash("sha256").update(String(offset)).digest().copy(bytes, offset);
    }
    for (let index = 0; index < count; index++) {
      fs.writeFileSync(path.join(payload, `${index}.bin`), bytes);
    }
  }
  if (!prepareOnly) {
    const result = collectNpmPackInventory(root, { timeoutMs: 120_000 });
    if (result.files.length !== count + 1) {
      throw new Error("Incomplete package inventory");
    }
    console.log(
      JSON.stringify({
        fixture,
        inputBytes: count * size,
        files: result.files.length,
        npmVersion: result.npmVersion,
        durationMs: result.durationMs,
        sha256: createHash("sha256").update(JSON.stringify(result.files)).digest("hex"),
      }),
    );
  }
} finally {
  if (!fixtureRoot) {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
