import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { observeSettlement } from "../../agents/promise-settlement.test-support.js";
import { getWorkerComputeCapacity } from "../../infra/worker-task-capacity.js";
import {
  readActualWorkspaceManifestImpl,
  readWorkspaceFileContentsWithLimit,
  readWorkspaceFileSnapshotWithLimit,
  scanActualWorkspaceManifest,
} from "./workspace-actual-manifest.js";
import { withWorkspaceHashMemo, workspaceStatIdentity } from "./workspace-hash-memo.js";
import { MAX_WORKSPACE_INVENTORY_TOTAL_BYTES } from "./workspace-inventory-limits.js";
import { sha256, workspaceFile } from "./workspace-manifest-fixtures.test-support.js";
import { writeWorkspaceFiles } from "./workspace-sync-scripts.test-support.js";

const mockState = vi.hoisted(() => ({
  sha256FileCalls: 0,
}));

vi.mock("../../infra/directory-durability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/directory-durability.js")>();
  return {
    ...actual,
    sha256File: (...args: Parameters<typeof actual.sha256File>) => {
      mockState.sha256FileCalls += 1;
      return actual.sha256File(...args);
    },
  };
});

vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:worker_threads")>()),
  isMainThread: true,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
});

type InventoryOptions = Parameters<typeof readActualWorkspaceManifestImpl>[0];

it.each([false, true])(
  "rejects omitted snapshot subvolumes before returning an inventory (selected: %s)",
  async (selected) => {
    const { root } = await inventoryFixture();
    const nested = path.join(root, "nested");
    await fs.mkdir(nested);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stats = await lstat(...args);
      if (args[0] === nested) {
        Reflect.set(stats, "ino", 2n);
      }
      return stats;
    });
    const lstatSync = fsSync.lstatSync.bind(fsSync);
    vi.spyOn(fsSync, "lstatSync").mockImplementation((...args) => {
      const stats = lstatSync(...args);
      if (stats && args[0] === nested) {
        Reflect.set(stats, "ino", 2n);
      }
      return stats;
    });
    syncBuiltinESMExports();
    const entries = vi.fn();
    await expect(
      scanActualWorkspaceManifest({
        root,
        baseCommit: null,
        btrfsSnapshot: true,
        includePaths: selected ? new Set(["nested"]) : undefined,
        onEntry: entries,
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_SNAPSHOT_INCOMPLETE" });
    expect(entries).not.toHaveBeenCalled();
  },
);

async function inventoryFixture(count = 0) {
  const root = await fs.realpath(tempDirs.make("workspace-inventory-"));
  const files = Array.from({ length: count }, (_, index) => `file-${index}.txt`);
  await Promise.all(files.map((file) => fs.writeFile(path.join(root, file), "inside")));
  const capture = (options: Omit<InventoryOptions, "root" | "baseCommit"> = {}) =>
    readActualWorkspaceManifestImpl({ root, baseCommit: null, ...options });
  return { root, files, capture };
}

it.each(["before traversal", "during traversal", "root resolution", "safe-root setup"] as const)(
  "rejects an empty inventory aborted %s",
  async (phase) => {
    const { root, capture } = await inventoryFixture();
    const controller = new AbortController();
    const reason = new Error("empty inventory aborted");
    const enteredGate = createEnteredGate();
    const setupFailure = phase === "root resolution" || phase === "safe-root setup";
    if (setupFailure) {
      const realpath = fs.realpath.bind(fs);
      vi.spyOn(fs, "realpath").mockImplementation(async (...args) => {
        if (String(args[0]) !== root) {
          return await realpath(...args);
        }
        const resolved = phase === "safe-root setup" ? await realpath(...args) : undefined;
        await enteredGate.hold();
        return resolved ?? (await realpath(...args));
      });
    }
    const opendir = fs.opendir.bind(fs);
    const opened = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const directory = await opendir(...args);
      await enteredGate.hold();
      return directory;
    });
    if (phase === "before traversal") {
      controller.abort(reason);
      enteredGate.release();
    }
    const scan = capture({
      signal: controller.signal,
      ...(phase === "before traversal" ? { includePaths: new Set<string>() } : {}),
    });
    const rejected = expect(scan).rejects.toBe(reason);
    try {
      if (phase !== "before traversal") {
        await enteredGate.entered;
        controller.abort(reason);
        if (setupFailure) {
          await fs.rmdir(root);
        }
        enteredGate.release();
      }
      await rejected;
      expect(opened).toHaveBeenCalledTimes(phase === "during traversal" ? 1 : 0);
    } finally {
      enteredGate.release();
      await Promise.allSettled([scan, rejected]);
    }
  },
);

const fileFailures = [false, true].flatMap((unchangedProbe) =>
  ["symlink replacement", "caller abort"].map((failure) => ({ unchangedProbe, failure })),
);
it.each(fileFailures)(
  "drains admitted file reads after $failure (probe: $unchangedProbe)",
  async ({ failure, unchangedProbe }) => {
    const { root, files } = await inventoryFixture(9);
    const outside = await fs.realpath(tempDirs.make("workspace-inventory-outside-"));
    await fs.writeFile(path.join(outside, "target.txt"), "outside");
    const controller = new AbortController();
    const reason = new Error("manifest scan aborted");
    const open = fs.open.bind(fs);
    const gates: Array<ReturnType<typeof createDeferred<void>>> = [];
    const gatedPaths: string[] = [];
    const firstClosed = createDeferred();
    let closed = 0;
    let releasing = false;
    const opened = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (!String(args[0]).startsWith(root + path.sep)) {
        return handle;
      }
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        await close();
        closed++;
        firstClosed.resolve();
      });
      if (!releasing) {
        const gate = createDeferred();
        gates.push(gate);
        gatedPaths.push(String(args[0]));
        await gate.promise;
      }
      return handle;
    });
    const selection = { includePaths: new Set(files), signal: controller.signal };
    const scan = scanActualWorkspaceManifest({
      root,
      baseCommit: null,
      ...selection,
      unchangedProbe,
      onEntry: () => {},
    });
    const settled = observeSettlement(scan);
    try {
      await vi.waitFor(() => expect(gates).toHaveLength(4));
      if (failure === "symlink replacement") {
        await fs.rename(gatedPaths[0]!, path.join(outside, "moved.txt"));
        await fs.symlink(path.join(outside, "target.txt"), gatedPaths[0]!);
      } else {
        controller.abort(reason);
      }
      gates[0]!.resolve();
      await firstClosed.promise;
      expect(settled()).toBe(false);
      expect(opened).toHaveBeenCalledTimes(4);
    } finally {
      releasing = true;
      for (const gate of gates) {
        gate.resolve();
      }
      await Promise.allSettled([scan]);
    }
    if (failure === "symlink replacement") {
      await expect(scan).rejects.toThrow();
    } else {
      await expect(scan).rejects.toBe(reason);
    }
    expect(opened).toHaveBeenCalledTimes(4);
    expect(closed).toBe(4);
  },
);

it.each([false, true])(
  "rejects generic memo hits through replaced parents (probe: %s)",
  async (unchangedProbe) => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const { root, capture } = await inventoryFixture();
    const outside = await fs.realpath(tempDirs.make("workspace-memo-outside-"));
    const parent = path.join(root, "nested");
    const target = path.join(parent, "file.txt");
    await fs.mkdir(parent);
    await fs.writeFile(target, "inside");
    const memo = new Map<string, string>();
    await withWorkspaceHashMemo(memo, () => capture());
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stats = await lstat(...args);
      if (String(args[0]) === target) {
        await fs.rename(parent, path.join(outside, "moved"));
        await fs.symlink(path.join(outside, "moved"), parent);
      }
      return stats;
    });
    await expect(
      withWorkspaceHashMemo(memo, () =>
        scanActualWorkspaceManifest({
          root,
          baseCommit: null,
          includePaths: new Set(["nested/file.txt"]),
          unchangedProbe,
          onEntry: () => {},
        }),
      ),
    ).rejects.toThrow("file changed while it was being read");
  },
);

const metadataFailures = [
  "metadata error",
  "caller abort",
  "abort before metadata error",
  "walk metadata error",
  "walk abort before metadata error",
] as const;
it.each(metadataFailures)("settles metadata after %s", async (failure) => {
  const walk = failure.startsWith("walk ");
  const metadataError = failure === "metadata error" || failure === "walk metadata error";
  const { root, files, capture } = await inventoryFixture(9);
  const lstat = fs.lstat.bind(fs);
  const gates: Array<ReturnType<typeof createDeferred<void>>> = [];
  const failed = createDeferred();
  const error = new Error("inventory metadata unavailable");
  const opened = vi.spyOn(fs, "open");
  const controller = new AbortController();
  const abortError = new Error("manifest scan aborted");
  let releasing = false;
  let started = 0;
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(root + path.sep)) {
      const first = started++ === 0;
      if (!releasing) {
        const gate = createDeferred();
        gates.push(gate);
        await gate.promise;
      }
      if (first) {
        failed.resolve();
        if (failure !== "caller abort") {
          throw error;
        }
      }
    }
    return await lstat(...args);
  });
  const scan = capture({
    ...(walk ? {} : { includePaths: new Set(files) }),
    signal: controller.signal,
  });
  const settled = observeSettlement(scan);
  try {
    await vi.waitFor(() => expect(gates).toHaveLength(4));
    if (!metadataError) {
      controller.abort(abortError);
    }
    gates[0]!.resolve();
    await failed.promise;
    expect(settled()).toBe(false);
    expect(started).toBe(4);
    if (metadataError) {
      await setImmediate();
      controller.abort(abortError);
    }
  } finally {
    releasing = true;
    for (const gate of gates) {
      gate.resolve();
    }
    await Promise.allSettled([scan]);
  }
  await expect(scan).rejects.toBe(metadataError ? error : abortError);
  expect(started).toBe(4);
  expect(opened).not.toHaveBeenCalled();
});

it("stops an admitted directory enumeration on caller cancellation", async () => {
  const { root, capture } = await inventoryFixture();
  const target = path.join(root, "directory");
  await fs.mkdir(target);
  await Promise.all(
    ["a.txt", "b.txt"].map((file) => fs.writeFile(path.join(target, file), "inside")),
  );
  const controller = new AbortController();
  const reason = new Error("directory scan aborted");
  const enteredGate = createEnteredGate();
  const opendir = fs.opendir.bind(fs);
  let visited = 0;
  let closed = false;
  vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
    const directory = await opendir(...args);
    if (String(args[0]) === target) {
      const iterate = directory[Symbol.asyncIterator].bind(directory);
      vi.spyOn(directory, Symbol.asyncIterator).mockImplementation(async function* () {
        try {
          for await (const entry of iterate()) {
            visited++;
            await enteredGate.hold();
            yield entry;
          }
        } finally {
          closed = true;
        }
        return undefined;
      });
    }
    return directory;
  });
  const scan = capture({
    includePaths: new Set(["directory"]),
    signal: controller.signal,
  });
  const rejected = expect(scan).rejects.toBe(reason);
  try {
    await enteredGate.entered;
    controller.abort(reason);
    enteredGate.release();
    await rejected;
    expect(visited).toBe(1);
    expect(closed).toBe(true);
  } finally {
    enteredGate.release();
    await Promise.allSettled([scan, rejected]);
  }
});

it("preserves bottom-up directory membership and canonical output across input orders", async () => {
  const root = await fs.realpath(tempDirs.make("workspace-inventory-membership-"));
  const files = [
    "cache/nested/node_modules/pkg/file.js",
    "mixed/child/keep.txt",
    "mixed/node_modules/pkg/file.js",
    "Zebra.txt",
    "älg.txt",
  ];
  await writeWorkspaceFiles(root, Object.fromEntries(files.map((file) => [file, file])));
  await fs.mkdir(path.join(root, "preserved/node_modules"), { recursive: true });
  await fs.symlink("../outside", path.join(root, "escaping"));
  const included = [
    "cache",
    "cache/nested",
    "cache/nested/node_modules",
    "mixed",
    "mixed/child",
    "mixed/child/keep.txt",
    "mixed/node_modules",
    "preserved",
    "preserved/node_modules",
    "Zebra.txt",
    "älg.txt",
    "escaping",
    "absent",
  ];
  const capture = (paths: string[]) =>
    readActualWorkspaceManifestImpl({
      root,
      baseCommit: null,
      includePaths: new Set(paths),
      preserveDirectories: new Set(["preserved"]),
    });
  const first = await capture(included);
  const reversed = await capture(included.toReversed());
  expect(first.manifest.directories).toEqual(["mixed", "mixed/child", "preserved"]);
  expect(first.manifest.entries.map((entry) => entry.path).toSorted()).toEqual([
    "Zebra.txt",
    "mixed/child/keep.txt",
    "älg.txt",
  ]);
  expect(reversed).toEqual(first);
});

it("reserves aggregate inventory bytes even when every file hits the hash memo", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  const { root, capture } = await inventoryFixture();
  const memo = new Map<string, string>();
  const metrics = { contentHashCount: 0, memoHitCount: 0 };
  for (const file of ["first.bin", "second.bin"]) {
    const target = path.join(root, file);
    await fs.writeFile(target, "");
    await fs.truncate(target, MAX_WORKSPACE_INVENTORY_TOTAL_BYTES / 2 + 1);
    memo.set(
      workspaceStatIdentity("gateway", await fs.stat(target, { bigint: true })),
      "a".repeat(64),
    );
  }
  await expect(withWorkspaceHashMemo(memo, () => capture(), metrics)).rejects.toThrow(
    "eligible byte limit",
  );
  expect(metrics).toMatchObject({ contentHashCount: 0, memoHitCount: 1 });
});

it("opens only changed file content while retaining fresh edits and deletions", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  const { root, files, capture } = await inventoryFixture(3);
  const memo = new Map<string, string>();
  const read = () => withWorkspaceHashMemo(memo, () => capture());
  const first = await read();
  const changed = path.join(root, files[1]!);
  const before = await fs.stat(changed);
  await fs.writeFile(changed, "edited");
  await fs.utimes(changed, before.atime, before.mtime);
  await fs.unlink(path.join(root, files[2]!));
  const next = await read();
  expect(next.manifestRef).not.toBe(first.manifestRef);
  expect(next.manifest.entries.map((entry) => entry.path)).toEqual(files.slice(0, 2));
  expect(next.manifest.entries[1]).toMatchObject({
    sha256: createHash("sha256").update("edited").digest("hex"),
  });
});

it("keeps concurrently captured inventory bytes isolated", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  vi.stubEnv("FS_SAFE_NATIVE_MODE", "off");
  const fixtures = await Promise.all(
    [0, 1].map(async (owner) => {
      const { root, capture } = await inventoryFixture();
      const entries = await Promise.all(
        Array.from({ length: 32 }, async (_, index) => {
          const file = `file-${index}.bin`;
          const bytes = Buffer.alloc(
            index % 7 === 0 ? 270_001 + index : 17 + index,
            owner * 32 + index,
          );
          await fs.writeFile(path.join(root, file), bytes);
          return workspaceFile(file, bytes);
        }),
      );
      const memo = new Map<string, string>();
      return { root, entries, capture: () => withWorkspaceHashMemo(memo, () => capture()) };
    }),
  );
  const activeBuffers = new Set<Buffer>();
  const open = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const fixture = fixtures.find(({ root }) => String(args[0]).startsWith(root + path.sep));
    if (fixture) {
      const read = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
        const buffer = readArgs[0];
        if (!Buffer.isBuffer(buffer)) {
          throw new Error("Expected a caller-owned inventory buffer");
        }
        expect(
          [...activeBuffers].every(
            (active) =>
              active.buffer !== buffer.buffer ||
              active.byteOffset + active.byteLength <= buffer.byteOffset ||
              buffer.byteOffset + buffer.byteLength <= active.byteOffset,
          ),
        ).toBe(true);
        activeBuffers.add(buffer);
        try {
          return await read(...readArgs);
        } finally {
          activeBuffers.delete(buffer);
        }
      });
    }
    return handle;
  });
  const capture = () => Promise.all(fixtures.map((fixture) => fixture.capture()));
  const manifests = await capture();
  for (const [index, fixture] of fixtures.entries()) {
    expect(manifests[index]!.manifest.entries).toEqual(
      fixture.entries.toSorted((left, right) => left.path.localeCompare(right.path)),
    );
  }
});

it.each(["", "\u0000binary\u00ff"])(
  "returns independently owned captured bytes for %j",
  async (content) => {
    const root = tempDirs.make("workspace-captured-bytes-");
    const target = path.join(root, "content.bin");
    const expected = Buffer.from(content);
    await fs.writeFile(target, expected);
    const [first, second] = await Promise.all([
      readWorkspaceFileContentsWithLimit(target, expected.length),
      readWorkspaceFileContentsWithLimit(target, expected.length),
    ]);
    expect(first).toMatchObject({
      type: "file",
      size: expected.length,
      sha256: sha256(expected),
    });
    expect(second).toEqual(first);
    if (first.type !== "file" || second.type !== "file") {
      throw new Error("Supported file did not return its captured contents");
    }
    expect(first.content).toEqual(expected);
    first.content.fill(0x58);
    expect(second.content).toEqual(expected);
  },
);

it.each(["inventory", "fixed limit", "captured contents"] as const)(
  "preserves the %s diagnosis when a file grows after its opened size is captured",
  async (mode) => {
    const { root, capture } = await inventoryFixture();
    const target = path.join(root, "growing.txt");
    await fs.writeFile(target, "a");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === target) {
        const stat = handle.stat.bind(handle);
        vi.spyOn(handle, "stat").mockImplementationOnce(async (...statArgs) => {
          const opened = await stat(...statArgs);
          await fs.appendFile(target, "b");
          return opened;
        });
      }
      return handle;
    });
    if (mode === "inventory") {
      await expect(capture()).rejects.toThrow("file changed while it was being read");
    } else {
      const snapshot =
        mode === "captured contents"
          ? readWorkspaceFileContentsWithLimit(target, 1)
          : readWorkspaceFileSnapshotWithLimit(target, 1, root);
      await expect(snapshot).resolves.toEqual({
        type: "unsupported",
      });
    }
  },
);

it("hashes large inventories across parallel workers with exact digests, modes, and memo reuse", async () => {
  const root = await fs.realpath(tempDirs.make("workspace-parallel-hash-"));
  const fileCount = 300;
  const expected = new Map<string, { sha256: string; mode: number; size: number }>();
  for (let index = 0; index < fileCount; index++) {
    const dir = path.join(root, `dir-${index % 10}`);
    await fs.mkdir(dir, { recursive: true });
    const relative = `dir-${index % 10}/file-${index}.txt`;
    const content = `payload-${index}-${"x".repeat(index % 37)}\n`;
    const fullPath = path.join(root, relative);
    await fs.writeFile(fullPath, content);
    const executable = index % 50 === 0;
    if (executable) {
      await fs.chmod(fullPath, 0o755);
    }
    expected.set(relative, {
      sha256: createHash("sha256").update(content).digest("hex"),
      mode: process.platform === "win32" ? 0o644 : executable ? 0o755 : 0o644,
      size: Buffer.byteLength(content),
    });
  }
  const realNow = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(realNow + 10_000);
  const openSpy = vi.spyOn(fs, "open");
  const memo = new Map<string, string>();
  const firstMetrics = { contentHashCount: 0, memoHitCount: 0 };
  const firstEntries = new Map<string, { sha256: string; mode: number; size: number }>();
  await withWorkspaceHashMemo(
    memo,
    () =>
      scanActualWorkspaceManifest({
        root,
        baseCommit: null,
        onEntry(entry) {
          if (entry.type === "file") {
            firstEntries.set(entry.path, {
              sha256: entry.sha256,
              mode: entry.mode,
              size: entry.size,
            });
          }
        },
      }),
    firstMetrics,
  );
  const computeLimit = getWorkerComputeCapacity().getSnapshot().limit;
  if (process.platform !== "win32" && computeLimit >= 2) {
    expect(openSpy).not.toHaveBeenCalled();
  }
  expect(firstEntries).toEqual(expected);
  expect(firstMetrics).toEqual({ contentHashCount: fileCount, memoHitCount: 0 });
  expect(memo.size).toBe(fileCount);

  const secondMetrics = { contentHashCount: 0, memoHitCount: 0 };
  const secondEntries = new Map<string, { sha256: string; mode: number; size: number }>();
  await withWorkspaceHashMemo(
    memo,
    () =>
      scanActualWorkspaceManifest({
        root,
        baseCommit: null,
        onEntry(entry) {
          if (entry.type === "file") {
            secondEntries.set(entry.path, {
              sha256: entry.sha256,
              mode: entry.mode,
              size: entry.size,
            });
          }
        },
      }),
    secondMetrics,
  );
  expect(secondEntries).toEqual(expected);
  expect(secondMetrics).toEqual({ contentHashCount: 0, memoHitCount: fileCount });

  // checkFileDigest stops early on the first mismatch instead of hashing all 300 files in workers
  const earlyStopMetrics = { contentHashCount: 0, memoHitCount: 0 };
  await expect(
    withWorkspaceHashMemo(
      new Map(),
      () =>
        readActualWorkspaceManifestImpl({
          root,
          baseCommit: null,
          checkFileDigest() {
            throw new Error("digest mismatch");
          },
        }),
      earlyStopMetrics,
    ),
  ).rejects.toThrow("digest mismatch");
  expect(earlyStopMetrics.contentHashCount).toBeLessThan(20);

  // hard-linked files reuse the first computed digest within the same scan
  const linkRoot = await fs.realpath(tempDirs.make("workspace-parallel-hardlink-"));
  const sharedContent = "shared-hardlink-payload\n";
  const baseFile = path.join(linkRoot, "base.txt");
  await fs.writeFile(baseFile, sharedContent);
  for (let index = 0; index < 299; index++) {
    await fs.link(baseFile, path.join(linkRoot, `link-${index}.txt`));
  }
  const linkMetrics = { contentHashCount: 0, memoHitCount: 0 };
  const linkEntries = new Map<string, string>();
  await withWorkspaceHashMemo(
    new Map(),
    () =>
      scanActualWorkspaceManifest({
        root: linkRoot,
        baseCommit: null,
        onEntry(entry) {
          if (entry.type === "file") {
            linkEntries.set(entry.path, entry.sha256);
          }
        },
      }),
    linkMetrics,
  );
  expect(linkEntries.size).toBe(300);
  expect(linkMetrics).toEqual({ contentHashCount: 1, memoHitCount: 299 });

  // falls back to in-thread hashing when the shared compute budget is saturated
  // without requesting checkpoints from active cooperative permits
  const capacity = getWorkerComputeCapacity();
  const checkpoint = vi.fn(() => true);
  const heldPermits = Array.from({ length: computeLimit }, () =>
    capacity.acquire(() => {}, checkpoint),
  );
  try {
    const inThreadOpenSpy = vi.spyOn(fs, "open");
    inThreadOpenSpy.mockClear();
    const saturatedEntries = new Map<string, { sha256: string; mode: number; size: number }>();
    await scanActualWorkspaceManifest({
      root,
      baseCommit: null,
      onEntry(entry) {
        if (entry.type === "file") {
          saturatedEntries.set(entry.path, {
            sha256: entry.sha256,
            mode: entry.mode,
            size: entry.size,
          });
        }
      },
    });
    expect(checkpoint).not.toHaveBeenCalled();
    expect(inThreadOpenSpy).toHaveBeenCalledTimes(fileCount);
    expect(saturatedEntries).toEqual(expected);
  } finally {
    for (const permit of heldPermits) {
      if (permit) {
        capacity.release(permit);
      }
    }
  }

  // propagates a shard read failure instead of returning a partial inventory
  const missingTarget = path.join(root, "dir-5/file-155.txt");
  await expect(
    scanActualWorkspaceManifest({
      root,
      baseCommit: null,
      checkDiscoveredCount() {
        fsSync.unlinkSync(missingTarget);
      },
      onEntry() {},
    }),
  ).rejects.toThrow(/ENOENT/u);

  // preserves WorkspaceInventoryByteLimitError when sibling shards are mid-read
  const overLimitRoot = await fs.realpath(tempDirs.make("workspace-parallel-limit-"));
  for (let index = 0; index < 260; index++) {
    const relative = `f-${String(index).padStart(3, "0")}.bin`;
    const fullPath = path.join(overLimitRoot, relative);
    if (index % 65 === 0) {
      await fs.writeFile(fullPath, "");
      await fs.truncate(fullPath, 1_200_000_000);
    } else {
      await fs.writeFile(fullPath, "ok\n");
    }
  }
  await expect(
    scanActualWorkspaceManifest({
      root: overLimitRoot,
      baseCommit: null,
      onEntry() {},
    }),
  ).rejects.toThrow("eligible byte limit");
  expect(capacity.getSnapshot().active).toBe(0);
});

it("deduplicates reusable hard links without a caller hash memo", async () => {
  const linkRoot = await fs.realpath(tempDirs.make("workspace-hardlink-no-memo-"));
  const sharedContent = "shared-hardlink-no-memo\n";
  const expectedSha = createHash("sha256").update(sharedContent).digest("hex");
  const baseFile = path.join(linkRoot, "base.txt");
  await fs.writeFile(baseFile, sharedContent);
  for (let index = 0; index < 299; index++) {
    await fs.link(baseFile, path.join(linkRoot, `link-${index}.txt`));
  }
  const realNow = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(realNow + 10_000);
  const openSpy = vi.spyOn(fs, "open");
  mockState.sha256FileCalls = 0;
  const entries = new Map<string, string>();
  await scanActualWorkspaceManifest({
    root: linkRoot,
    baseCommit: null,
    onEntry(entry) {
      if (entry.type === "file") {
        entries.set(entry.path, entry.sha256);
      }
    },
  });
  expect(entries.size).toBe(300);
  expect([...entries.values()].every((digest) => digest === expectedSha)).toBe(true);
  // Only 1 unique file inode is hashed; all 300 paths are still opened and verified in-thread.
  expect(openSpy).toHaveBeenCalledTimes(300);
  expect(mockState.sha256FileCalls).toBe(1);
});
