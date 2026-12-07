// @vitest-environment node
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openControlUiSidecarCache } from "../../config/control-ui-sidecar-cache.ts";

let root: string;
const fileName = "assets/app.js";
const source = Buffer.from("exact bytes");
const dbName = "control-ui-sidecars-v1.sqlite";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "openclaw-ui-sidecars-"));
});

afterEach(() => {
  fs.rmSync(root, { force: true, recursive: true });
});

it("reuses exact input across connections while separating content, names, boot mode and policy", async () => {
  const policy = path.join(root, "policy");
  fs.writeFileSync(policy, "one");
  const first = openControlUiSidecarCache(root, [policy])!;
  const second = openControlUiSidecarCache(root, [policy])!;
  const canonical = [{ fileName: fileName + ".br", source: Buffer.from("variant") }];
  const compress = vi.fn(async () => canonical);
  try {
    expect(await first.resolve(fileName, source, false, compress)).toEqual(canonical);
    expect(await second.resolve(fileName, source, false, compress)).toEqual(canonical);
    expect(compress).toHaveBeenCalledTimes(1);
    await second.resolve(fileName, Buffer.from("different bytes"), false, compress);
    await first.resolve(fileName, source, true, compress);
    const renamed = "assets/renamed.js";
    const compressRenamed = vi.fn(async () => [
      { fileName: renamed + ".br", source: Buffer.from("variant") },
    ]);
    await second.resolve(renamed, source, false, compressRenamed);
    expect(compressRenamed).toHaveBeenCalledOnce();
    expect(compress).toHaveBeenCalledTimes(3);
    fs.writeFileSync(policy, "two");
    const newPolicy = openControlUiSidecarCache(root, [policy])!;
    try {
      await newPolicy.resolve(fileName, source, false, compress);
      expect(compress).toHaveBeenCalledTimes(4);
    } finally {
      newPolicy.close();
    }
  } finally {
    first.close();
    second.close();
  }
});

it("recompresses on corrupt rows and writer locks without swallowing compressor failures", async () => {
  const cache = openControlUiSidecarCache(root, [])!;
  const db = new DatabaseSync(path.join(root, dbName));
  const compress = vi.fn(async () => []);
  try {
    await cache.resolve(fileName, source, false, compress);
    await cache.resolve(fileName, source, false, compress);
    expect(compress).toHaveBeenCalledOnce();
    db.exec("UPDATE sidecars SET br = x'010203'");
    expect(await cache.resolve(fileName, source, false, compress)).toEqual([]);
    expect(compress).toHaveBeenCalledTimes(2);
    db.exec("BEGIN EXCLUSIVE");
    expect(await cache.resolve(fileName, source, false, compress)).toEqual([]);
    expect(compress).toHaveBeenCalledTimes(3);
    await expect(
      cache.resolve(fileName, source, false, async () => {
        throw new Error("compressor failed");
      }),
    ).rejects.toThrow("compressor failed");
  } finally {
    db.close();
    cache.close();
  }
  fs.writeFileSync(path.join(root, dbName), "not a database");
  expect(openControlUiSidecarCache(root, [])).toBeUndefined();
});

it("keeps accepting new inputs after reaching the on-disk size cap", async () => {
  const maxBytes = 64 * 1024;
  const first = openControlUiSidecarCache(root, [], maxBytes)!;
  const second = openControlUiSidecarCache(root, [], maxBytes)!;
  const compress = vi.fn(async () => [
    { fileName: fileName + ".gz", source: Buffer.alloc(8192, 1) },
  ]);
  try {
    for (let i = 0; i < 24; i++) {
      await (i % 2 ? first : second).resolve(fileName, Buffer.from([i]), false, compress);
    }
    await second.resolve(fileName, Buffer.from([23]), false, compress);
    expect(compress).toHaveBeenCalledTimes(24);
    await first.resolve(fileName, Buffer.from([0]), false, compress);
    expect(compress).toHaveBeenCalledTimes(25);
    expect(fs.statSync(path.join(root, dbName)).size).toBeLessThanOrEqual(maxBytes);
  } finally {
    first.close();
    second.close();
  }
});
