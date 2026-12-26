import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import {
  prepareLocalWorkspaceFingerprints,
  rebindClonedWorkspaceFingerprints,
} from "./local-workspace-fingerprints.js";
import {
  createLocalWorkspaceManifestTree,
  updateLocalWorkspaceManifestTree,
  type LocalWorkspaceManifestNode,
  type LocalWorkspaceManifestRecord,
} from "./local-workspace-manifest-tree.js";
import type { LocalWorkspaceCapture } from "./local-workspace-store.types.js";
import { scanActualWorkspaceManifest } from "./workspace-actual-manifest.js";
import { withWorkspaceHashMemo } from "./workspace-hash-memo.js";
import { executeWorkspaceManifestComputation } from "./workspace-manifest-computation.runtime.js";
import { parseWorkerWorkspaceManifest } from "./workspace-manifest.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

type Baseline = {
  records: Map<string, LocalWorkspaceManifestRecord>;
  treeRoot: string;
  blob: Buffer | null;
};

async function capture(
  root: string,
  baseline?: Baseline,
  blob = baseline?.blob,
  source?: LocalWorkspaceCapture,
) {
  const nodes: LocalWorkspaceManifestNode[] = [];
  const metrics = { contentHashCount: 0, memoHitCount: 0 };
  const scanStartedAtMs = Date.now();
  const previous = baseline?.records ?? createLocalWorkspaceManifestTree([]);
  const fingerprints = prepareLocalWorkspaceFingerprints(
    previous,
    baseline?.treeRoot ?? previous.get("")!.treeRef,
    blob ?? null,
    scanStartedAtMs,
    source,
  );
  await withWorkspaceHashMemo(
    new Map(),
    () =>
      scanActualWorkspaceManifest({
        root,
        baseCommit: null,
        reuseFile: fingerprints.reuseFile,
        onEntry(node, identity) {
          nodes.push(node);
          if (identity) {
            fingerprints.observe(node.path, identity);
          }
        },
      }),
    metrics,
  );
  const records = createLocalWorkspaceManifestTree(nodes);
  const treeRoot = records.get("")!.treeRef;
  return {
    records,
    treeRoot,
    blob: fingerprints.encode(records, treeRoot),
    metrics,
  };
}

function mockFileCtime(ctimeNs: bigint) {
  const lstatSync = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stats = lstatSync(...args);
    if (stats) {
      Reflect.set(stats, "ctimeNs", ctimeNs);
    }
    return stats;
  });
  const fstatSync = fsSync.fstatSync.bind(fsSync);
  vi.spyOn(fsSync, "fstatSync").mockImplementation((...args) => {
    const stats = fstatSync(...args);
    Reflect.set(stats, "ctimeNs", ctimeNs);
    return stats;
  });
  syncBuiltinESMExports();
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const stats = await lstat(...args);
    Reflect.set(stats, "ctimeNs", ctimeNs);
    return stats;
  });
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const stat = handle.stat.bind(handle);
    vi.spyOn(handle, "stat").mockImplementation(async (...statArgs) => {
      const stats = await stat(...statArgs);
      Reflect.set(stats, "ctimeNs", ctimeNs);
      return stats;
    });
    return handle;
  });
}

async function fixture(ctimeNs = 1n) {
  mockFileCtime(ctimeNs);
  const root = await fs.realpath(dirs.make("workspace-fingerprints-"));
  await fs.mkdir(path.join(root, "a"));
  await fs.mkdir(path.join(root, "b"));
  await fs.writeFile(path.join(root, "a/file.txt"), "AAAA");
  await fs.writeFile(path.join(root, "b/file.txt"), "BBBB");
  return { root, baseline: await capture(root) };
}

it("hashes and reports same-size files swapped by ancestor-directory renames after restart", async () => {
  const { root, baseline } = await fixture();
  const before = await fs.stat(path.join(root, "a/file.txt"), { bigint: true });
  await fs.rename(path.join(root, "a"), path.join(root, "temporary"));
  await fs.rename(path.join(root, "b"), path.join(root, "a"));
  await fs.rename(path.join(root, "temporary"), path.join(root, "b"));
  const after = await fs.stat(path.join(root, "b/file.txt"), { bigint: true });
  expect(after.ctimeNs).toBe(before.ctimeNs);
  const current = await capture(root, baseline);
  expect(current.metrics.contentHashCount).toBe(2);
  expect(current.treeRoot).not.toBe(baseline.treeRoot);
  expect(current.records.get("a/file.txt")!.node).toMatchObject({ sha256: hash("BBBB") });
  expect(current.records.get("b/file.txt")!.node).toMatchObject({ sha256: hash("AAAA") });
});

it("reuses unchanged file hashes with old identical ctimes after restart", async () => {
  const { root, baseline } = await fixture();
  const compress = vi.spyOn(resolveZstdCodec(), "compress");
  const unchanged = await capture(root, baseline);
  expect(unchanged.metrics.contentHashCount).toBe(0);
  expect(unchanged.treeRoot).toBe(baseline.treeRoot);
  expect(compress).not.toHaveBeenCalled();
  expect(unchanged.blob).toBe(baseline.blob);
});

it("indexes file slots once per resident tree and rebuilds them after a rename", async () => {
  const { root, baseline: saved } = await fixture();
  const baseline = { ...saved, records: new Map(saved.records) };
  const other = { ...saved, records: new Map(saved.records) };
  const walks = vi.spyOn(baseline.records, "values");
  const otherWalks = vi.spyOn(other.records, "values");
  for (const source of [baseline, other, baseline, other]) {
    const current = await capture(root, source);
    expect(current.metrics.contentHashCount).toBe(0);
    expect(current.blob).toBe(source.blob);
  }
  expect(walks).toHaveBeenCalledTimes(1);
  expect(otherWalks).toHaveBeenCalledTimes(1);

  await fs.rename(path.join(root, "a/file.txt"), path.join(root, "a/new.txt"));
  const file = baseline.records.get("a/file.txt")!.node;
  updateLocalWorkspaceManifestTree(baseline.records, [
    { path: file.path },
    { path: "a/new.txt", node: { ...file, path: "a/new.txt" } },
  ]);
  baseline.treeRoot = baseline.records.get("")!.treeRef;
  const changed = await capture(root, baseline);
  expect(changed.metrics.contentHashCount).toBe(2);
  expect(changed.treeRoot).toBe(baseline.treeRoot);
  expect(walks).toHaveBeenCalledTimes(2);
  const settled = await capture(root, { ...baseline, blob: changed.blob });
  expect(settled.metrics.contentHashCount).toBe(0);
});

it("keeps snapshot fingerprints usable by the live source after changed-file acceptance", async () => {
  const { root, baseline } = await fixture();
  const sourceDev = (await fs.stat(root, { bigint: true })).dev;
  const snapshotDev = sourceDev + 1n;
  const source = { root, sourceDev, snapshotDev, capturedAtMs: Date.now() };
  vi.restoreAllMocks();
  const lstat = fs.lstat.bind(fs);
  const snapshots = vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    const stats = await lstat(...args);
    Reflect.set(stats, "dev", snapshotDev);
    Reflect.set(stats, "ctimeNs", 1n);
    return stats;
  });
  const lstatSync = fsSync.lstatSync.bind(fsSync);
  vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
    const stats = lstatSync(...args);
    if (stats) {
      Reflect.set(stats, "dev", snapshotDev);
      Reflect.set(stats, "ctimeNs", 1n);
    }
    return stats;
  });
  syncBuiltinESMExports();
  const unchanged = await capture(root, baseline, baseline.blob, source);
  expect(unchanged.metrics.contentHashCount).toBe(0);
  snapshots.mockRestore();
  vi.restoreAllMocks();
  mockFileCtime(1n);
  await fs.writeFile(path.join(root, "c.txt"), "CCCC");
  const modified = await capture(root, baseline);
  const fingerprints = prepareLocalWorkspaceFingerprints(
    modified.records,
    modified.treeRoot,
    null,
    Date.now(),
    source,
  );
  for (const { node } of modified.records.values()) {
    if (node.type !== "file") {
      continue;
    }
    const stats = await fs.lstat(path.join(root, node.path), { bigint: true });
    fingerprints.observe(
      node.path,
      `gateway:${snapshotDev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
    );
  }
  const accepted = { ...modified, blob: fingerprints.encode(modified.records, modified.treeRoot) };
  expect((await capture(root, accepted)).metrics.contentHashCount).toBe(0);
});

it("re-encodes an unchanged tree when a file identity changes", async () => {
  const { root, baseline } = await fixture();
  vi.restoreAllMocks();
  mockFileCtime(2n);
  const compress = vi.spyOn(resolveZstdCodec(), "compress");
  const current = await capture(root, baseline);
  expect(current.treeRoot).toBe(baseline.treeRoot);
  expect(current.metrics.contentHashCount).toBe(2);
  expect(compress).toHaveBeenCalledTimes(1);
  expect(current.blob).not.toEqual(baseline.blob);
});

it("carries snapshot file identities into a clone with newly prepared directories", async () => {
  const { root, baseline } = await fixture();
  const dev = (await fs.stat(root, { bigint: true })).dev;
  const template = await capture(root, baseline, baseline.blob, {
    root,
    sourceDev: dev + 1n,
    snapshotDev: dev,
    capturedAtMs: Date.now(),
  });
  await fs.mkdir(path.join(root, "skills"));
  const records = createLocalWorkspaceManifestTree([
    ...[...baseline.records.values()].map(({ node }) => node).filter((node) => node.path !== ""),
    { path: "skills", type: "directory" },
  ]);
  const treeRoot = records.get("")!.treeRef;
  const blob = rebindClonedWorkspaceFingerprints(template.blob, template.treeRoot, treeRoot, dev);
  const unchanged = await capture(root, { records, treeRoot, blob });
  expect(unchanged.metrics.contentHashCount).toBe(0);
  expect(unchanged.treeRoot).toBe(treeRoot);
  expect(rebindClonedWorkspaceFingerprints(template.blob, treeRoot, treeRoot, dev)).toBeNull();
});

it("hashes a same-size edit with a recent identical ctime after restart", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { root, baseline } = await fixture(BigInt(now) * 1_000_000n);
  await fs.writeFile(path.join(root, "a/file.txt"), "CCCC");
  const modified = await capture(root, baseline);
  expect(modified.metrics.contentHashCount).toBe(2);
  expect(modified.records.get("a/file.txt")!.node).toMatchObject({ sha256: hash("CCCC") });
  expect(modified.treeRoot).not.toBe(baseline.treeRoot);

  now += 3_000;
  const compress = vi.spyOn(resolveZstdCodec(), "compress");
  const settled = await capture(root, modified);
  expect(settled.metrics.contentHashCount).toBe(2);
  expect(settled.treeRoot).toBe(modified.treeRoot);
  expect(compress).toHaveBeenCalledTimes(1);
  expect(settled.blob).not.toEqual(modified.blob);
  const reusable = await capture(root, settled);
  expect(reusable.metrics.contentHashCount).toBe(0);
  expect(reusable.treeRoot).toBe(modified.treeRoot);
});

it.each([
  { scanMs: 3_000, content: "AAAA", rehashed: 0 },
  { scanMs: 1_000, content: "CCCC", rehashed: 2 },
])(
  "rehashes $rehashed files after a $scanMs ms scan of a new private checkout",
  async ({ scanMs, content, rehashed }) => {
    const checkedOutAtMs = Date.now();
    let now = checkedOutAtMs;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { root } = await fixture(BigInt(checkedOutAtMs) * 1_000_000n);
    const open = vi.mocked(fs.open).getMockImplementation()!;
    vi.mocked(fs.open).mockImplementation(async (...args) => {
      now = checkedOutAtMs + scanMs;
      return await open(...args);
    });
    const { value } = await executeWorkspaceManifestComputation({
      type: "workspace.manifest.initial",
      input: { payload: new TextEncoder().encode(JSON.stringify({ root, baseCommit: null })) },
    });
    const { entries, directories = [] } = parseWorkerWorkspaceManifest(
      value.rawManifest,
      value.manifestRef,
    );
    const records = createLocalWorkspaceManifestTree([
      ...entries,
      ...directories.map((entryPath) => ({ path: entryPath, type: "directory" as const })),
    ]);
    const treeRoot = records.get("")!.treeRef;
    const blob = value.projectionFingerprints ? Buffer.from(value.projectionFingerprints) : null;

    now += 60_000;
    await fs.writeFile(path.join(root, "a/file.txt"), content);
    const next = await capture(root, { records, treeRoot, blob });
    expect(next.metrics.contentHashCount).toBe(rehashed);
    expect(next.records.get("a/file.txt")!.node).toMatchObject({ sha256: hash(content) });
  },
);

it("ignores an older valid blob entirely after the baseline root changes", async () => {
  const { root, baseline } = await fixture();
  await fs.writeFile(path.join(root, "a/file.txt"), "CCCC");
  const current = await capture(root);
  expect(current.treeRoot).not.toBe(baseline.treeRoot);
  const restarted = await capture(root, current, baseline.blob);
  expect(restarted.metrics.contentHashCount).toBe(2);
  expect(restarted.treeRoot).toBe(current.treeRoot);
});

it.each(["wrong count", "truncated", "unsupported version", "different device"] as const)(
  "hashes every file when a fingerprint blob has a %s",
  async (defect) => {
    const { root, baseline } = await fixture();
    expect(baseline.blob).not.toBeNull();
    const codec = resolveZstdCodec();
    let bytes = codec.decompress(baseline.blob!);
    if (defect === "wrong count") {
      bytes.writeUInt32LE(1, 41);
    }
    if (defect === "truncated") {
      bytes = bytes.subarray(0, -1);
    }
    if (defect === "unsupported version") {
      bytes[0] = 2;
    }
    if (defect === "different device") {
      bytes.writeBigUInt64LE(bytes.readBigUInt64LE(1) + 1n, 1);
    }
    const current = await capture(root, baseline, codec.compress(bytes));
    expect(current.metrics.contentHashCount).toBe(2);
    expect(current.treeRoot).toBe(baseline.treeRoot);
  },
);

it("hashes every file for undecodable fingerprints", async () => {
  const { root, baseline } = await fixture();
  const current = await capture(root, baseline, Buffer.from("invalid zstd"));
  expect(current.metrics.contentHashCount).toBe(2);
  expect(current.treeRoot).toBe(baseline.treeRoot);
});

it("preserves v1 slots and exact u64 identities when file paths are added and removed", () => {
  const file = (entryPath: string): LocalWorkspaceManifestNode => ({
    path: entryPath,
    type: "file",
    mode: 0o644,
    size: 4,
    sha256: hash("AAAA"),
  });
  const baseline = createLocalWorkspaceManifestTree([file("b.txt"), file("d.txt")]);
  const treeRoot = baseline.get("")!.treeRef;
  const bytes = Buffer.alloc(77);
  bytes.writeUInt8(1, 0);
  bytes.writeBigUInt64LE(18446744073709551615n, 1);
  Buffer.from(treeRoot.slice(7), "hex").copy(bytes, 9);
  bytes.writeUInt32LE(2, 41);
  bytes.writeBigUInt64LE(9007199254740993n, 45);
  bytes.writeBigInt64LE(1n, 53);
  bytes.writeBigUInt64LE(9007199254740995n, 61);
  bytes.writeBigInt64LE(2n, 69);
  const codec = resolveZstdCodec();
  const scan = prepareLocalWorkspaceFingerprints(
    baseline,
    treeRoot,
    codec.compress(bytes),
    Date.now(),
  );
  expect(
    scan.reuseFile("b.txt", {
      dev: 18446744073709551615n,
      ino: 9007199254740993n,
      size: 4n,
      ctimeNs: 1n,
    }),
  ).toBe(baseline.get("b.txt")!.node);
  scan.observe("a.txt", "gateway:18446744073709551615:9007199254740997:4:0:3");
  const current = createLocalWorkspaceManifestTree([file("b.txt"), file("a.txt")]);
  const currentRoot = current.get("")!.treeRef;
  Buffer.from(currentRoot.slice(7), "hex").copy(bytes, 9);
  bytes.writeBigUInt64LE(9007199254740997n, 45);
  bytes.writeBigInt64LE(3n, 53);
  bytes.writeBigUInt64LE(9007199254740993n, 61);
  bytes.writeBigInt64LE(1n, 69);
  const walks = vi.spyOn(current, "values");
  const insertions = vi.spyOn(Map.prototype, "set");
  const accepted = scan.encode(current, currentRoot)!;
  const indexed = insertions.mock.calls.filter(([key]) => key === "a.txt" || key === "b.txt");
  insertions.mockRestore();
  expect(indexed).toHaveLength(0);
  expect(codec.decompress(accepted)).toEqual(bytes);
  const reopened = prepareLocalWorkspaceFingerprints(current, currentRoot, accepted, Date.now());
  expect(
    reopened.reuseFile("a.txt", {
      dev: 18446744073709551615n,
      ino: 9007199254740997n,
      size: 4n,
      ctimeNs: 3n,
    }),
  ).toBe(current.get("a.txt")!.node);
  expect(walks).toHaveBeenCalledTimes(1);
});
