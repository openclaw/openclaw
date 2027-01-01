import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as tar from "tar/raw";
import { afterEach, expect, it, vi } from "vitest";
import {
  copyWorkerNativeArchiveCache,
  prepareWorkerDarwinNativeAssets,
} from "../../scripts/lib/fs-safe-worker-native-assets.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllGlobals());

async function fixture() {
  const root = await fs.realpath(temp.make("native-archives-"));
  const snapshot = await fs.realpath(temp.make("native-snapshot-"));
  const packageDir = path.join(root, "package");
  await fs.mkdir(packageDir);
  await fs.writeFile(path.join(packageDir, "fs-safe-native.node"), "synthetic-addon");
  const chunks: Buffer[] = [];
  for await (const chunk of tar.create({ cwd: root, gzip: true }, [
    "package/fs-safe-native.node",
  ])) {
    chunks.push(Buffer.from(chunk));
  }
  const bytes = Buffer.concat(chunks);
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const digest = createHash("sha256").update(integrity).digest("hex");
  const targets = ["darwin-arm64", "darwin-x64"];
  const names = targets.map((target) => "@openclaw/fs-safe-" + target);
  const filenames = targets.map((target) => `${target}-1.2.3-${digest}.tgz`);
  const cache = path.join(root, ".artifacts/worker-native-assets");
  await fs.mkdir(cache, { recursive: true });
  for (const filename of filenames) {
    await fs.writeFile(path.join(cache, filename), bytes);
  }
  const manifest = path.join(root, "manifest.json");
  await fs.writeFile(
    manifest,
    JSON.stringify({
      optionalDependencies: Object.fromEntries(names.map((name) => [name, "1.2.3"])),
    }),
  );
  await fs.writeFile(
    path.join(snapshot, "pnpm-lock.yaml"),
    JSON.stringify({
      packages: Object.fromEntries(
        names.map((name) => [name + "@1.2.3", { resolution: { integrity } }]),
      ),
    }),
  );
  const fetch = vi.fn(() => {
    throw new Error("Offline input must not fetch");
  });
  vi.stubGlobal("fetch", fetch);
  return {
    root,
    snapshot,
    cache,
    manifest,
    filenames,
    fetch,
    copy: (options?: Parameters<typeof copyWorkerNativeArchiveCache>[3]) =>
      copyWorkerNativeArchiveCache(root, snapshot, manifest, options),
  };
}

it("copies only pinned public archives usable offline", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.cache, "unrelated-private.tgz"), "must not copy");
  await f.copy();
  expect(
    (await fs.readdir(path.join(f.snapshot, ".artifacts/worker-native-assets"))).toSorted(),
  ).toEqual(f.filenames.toSorted());
  const assets = await prepareWorkerDarwinNativeAssets(f.snapshot, f.manifest);
  expect(assets.map((asset) => asset.source.toString())).toEqual([
    "synthetic-addon",
    "synthetic-addon",
  ]);
  expect(f.fetch).not.toHaveBeenCalled();
});

it("rejects tampered native bytes before copying or fetching", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.cache, f.filenames[0]!), "not the pinned archive");
  await expect(f.copy()).rejects.toThrow("integrity mismatch");
  await expect(fs.stat(path.join(f.snapshot, ".artifacts"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.fetch).not.toHaveBeenCalled();
});

it("names the package and the reason when its download fails", async () => {
  const f = await fixture();
  f.fetch.mockImplementation(() => {
    throw new TypeError("terminated", { cause: new Error("Body Timeout Error") });
  });
  await expect(prepareWorkerDarwinNativeAssets(f.snapshot, f.manifest)).rejects.toThrow(
    /Could not download @openclaw\/fs-safe-darwin-\w+@1\.2\.3: TypeError: terminated \(Error: Body Timeout Error\)/u,
  );
  await vi.waitFor(() => expect(f.fetch).toHaveBeenCalledTimes(2));
});

it("optionally copies only the complete pinned set", async () => {
  const f = await fixture();
  await fs.writeFile(path.join(f.cache, "unrelated-private.tgz"), "must not copy");
  expect(await f.copy({ optional: true })).toHaveLength(2);
  expect(
    (await fs.readdir(path.join(f.snapshot, ".artifacts/worker-native-assets"))).toSorted(),
  ).toEqual(f.filenames.toSorted());
  expect(f.fetch).not.toHaveBeenCalled();
});

it.each(["missing-lock", "malformed-lock", "missing-manifest", "malformed-manifest", "other-pins"])(
  "leaves historical qualification to the build for %s metadata",
  async (kind) => {
    const f = await fixture();
    if (kind === "missing-lock") {
      await fs.unlink(path.join(f.snapshot, "pnpm-lock.yaml"));
    } else if (kind === "malformed-lock") {
      await fs.writeFile(path.join(f.snapshot, "pnpm-lock.yaml"), "packages: [");
    } else if (kind === "missing-manifest") {
      await fs.unlink(f.manifest);
    } else if (kind === "malformed-manifest") {
      await fs.writeFile(f.manifest, "{");
    } else {
      await fs.writeFile(path.join(f.snapshot, "pnpm-lock.yaml"), "packages: {}");
    }
    expect(await f.copy({ optional: true })).toEqual([]);
    await expect(f.copy()).rejects.toThrow();
    await expect(fs.stat(path.join(f.snapshot, ".artifacts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(f.fetch).not.toHaveBeenCalled();
  },
);

it("does not partially seed a historical cache", async () => {
  const f = await fixture();
  await fs.unlink(path.join(f.cache, f.filenames[1]!));
  expect(await f.copy({ optional: true })).toEqual([]);
  await expect(f.copy()).rejects.toThrow("Offline worker native archive unavailable");
  await expect(fs.stat(path.join(f.snapshot, ".artifacts"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.fetch).not.toHaveBeenCalled();
});

it.each(["tampered", "symlink", "directory", "oversized"])(
  "rejects an available %s archive even when its sibling is absent",
  async (kind) => {
    const f = await fixture();
    const file = path.join(f.cache, f.filenames[0]!);
    await fs.unlink(path.join(f.cache, f.filenames[1]!));
    if (kind === "tampered") {
      await fs.writeFile(file, "not the pinned archive");
    } else if (kind === "oversized") {
      await fs.truncate(file, 32 * 1024 * 1024 + 1);
    } else {
      await fs.unlink(file);
      if (kind === "symlink") {
        await fs.symlink(f.manifest, file);
      } else {
        await fs.mkdir(file);
      }
    }
    await expect(f.copy({ optional: true })).rejects.toThrow(
      kind === "tampered" ? "integrity mismatch" : "Offline worker native archive unavailable",
    );
    await expect(fs.stat(path.join(f.snapshot, ".artifacts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(f.fetch).not.toHaveBeenCalled();
  },
);
