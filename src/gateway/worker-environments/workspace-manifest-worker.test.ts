import fs from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit } from "../../agents/worktrees/git.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withWorkspaceHashMemo } from "./workspace-hash-memo.js";
import { useAgedWorkspaceHashClock } from "./workspace-hash-memo.test-support.js";
import { MAX_WORKSPACE_INVENTORY_ENTRIES } from "./workspace-inventory-limits.js";
import { sha256 as digest, workspaceFile } from "./workspace-manifest-fixtures.test-support.js";
import {
  captureWorkspaceManifest,
  captureWorkspaceManifestDocument,
  captureWorkspaceManifestReference,
  captureWorkspaceSnapshot,
  parseWorkspaceManifestPair,
  prepareWorkspaceBaseRefresh,
  workspaceManifestPaths,
  workspaceSnapshotsEqual,
} from "./workspace-manifest-worker.js";
import type { WorkerWorkspaceManifestEntry } from "./workspace-manifest.js";
import { workspaceProcessTestEntrypoints } from "./workspace-process-runtime.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const adapterUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.manifestWorker);
const limitsUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.inventoryLimits).href;
useAgedWorkspaceHashClock();
afterEach(() => vi.restoreAllMocks());

const encode = (entries: WorkerWorkspaceManifestEntry[], baseCommit: string | null = null) => {
  const raw = JSON.stringify({
    version: 1,
    baseCommit,
    entries: entries.toSorted((left, right) => (left.path < right.path ? -1 : 1)),
  });
  return { raw, ref: `sha256:${digest(raw)}` };
};
const pair = (base: ReturnType<typeof encode>, current: ReturnType<typeof encode>) => ({
  baseRaw: base.raw,
  baseRef: base.ref,
  currentRaw: current.raw,
  currentRef: current.ref,
});
async function runScript(script: string, timeoutMs = 60_000, execArgv: string[] = []) {
  const result = await runCommandWithTimeout(
    [
      process.execPath,
      ...execArgv,
      ...resolveRuntimeWorkerArgv(adapterUrl).slice(0, -1),
      "--input-type=module",
      "--eval",
      script,
    ],
    { timeoutMs, maxOutputBytes: 64 * 1024, killProcessTree: true },
  );
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

it.each([false, true])(
  "keeps worker scans equivalent and services cancellation during a large path depth (snapshot: %s)",
  async (btrfsSnapshot) => {
    const root = await fs.realpath(tempDirs.make("workspace-snapshot-worker-"));
    const files = Array.from({ length: 128 }, (_, index) => `file-${index}.txt`);
    await Promise.all(files.map((file) => fs.writeFile(path.join(root, file), "inside")));
    const scannerUrl = new URL("./workspace-actual-manifest.ts", import.meta.url);
    const source = `
    import { parentPort, workerData } from "node:worker_threads";
    import { setImmediate } from "node:timers";
    import { scanActualWorkspaceManifest } from ${JSON.stringify(scannerUrl.href)};
    const input = { root: workerData.root, baseCommit: null, includePaths: new Set(workerData.files) };
    const normal = [];
    const snapshot = [];
    await scanActualWorkspaceManifest({ ...input, onEntry: entry => normal.push(entry) });
    await scanActualWorkspaceManifest({ ...input, btrfsSnapshot: true, onEntry: entry => snapshot.push(entry) });
    const accepted = new Map(normal.map(entry => [entry.path, entry]));
    const controller = new AbortController();
    let observed = 0;
    let failure;
    try {
      await scanActualWorkspaceManifest({
        ...input, btrfsSnapshot: workerData.btrfsSnapshot, signal: controller.signal,
        reuseFile: relative => accepted.get(relative),
        onEntry: () => {
          if (++observed === 1) setImmediate(() => controller.abort(new Error("cancel snapshot")));
        },
      });
    } catch (error) { failure = error.message; }
    const sorted = entries => entries.sort((left, right) => left.path.localeCompare(right.path));
    parentPort.postMessage({ normal: sorted(normal), snapshot: sorted(snapshot), observed, failure });
  `;
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), {
      workerData: { root, files, btrfsSnapshot },
      execArgv: resolveRuntimeWorkerThreadExecArgv(scannerUrl),
    });
    try {
      const result = await new Promise<{
        normal: unknown[];
        snapshot: unknown[];
        observed: number;
        failure: string;
      }>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      expect(result.snapshot).toEqual(result.normal);
      expect(result.snapshot).toHaveLength(files.length);
      expect(result.failure).toBe("cancel snapshot");
      expect(result.observed).toBeGreaterThan(0);
      expect(result.observed).toBeLessThanOrEqual(32);
    } finally {
      await worker.terminate();
    }
  },
);

it("releases decoded tree entries while their encoded worker operation is pending", async () => {
  const result = await runScript(
    `
      import { setImmediate } from "node:timers/promises";
      import { computeWorkspaceManifest, prepareWorkspaceTreeInput } from ${JSON.stringify(adapterUrl.href)};
      await computeWorkspaceManifest({
        type: "workspace.manifest.parse",
        input: { raw: new TextEncoder().encode(JSON.stringify({ version: 1, baseCommit: null, entries: [] })) },
      });
      const pool = globalThis[Symbol.for("openclaw.gitOperations")].workspace;
      const deferred = Promise.withResolvers();
      let submitted;
      // Hold execution after real broker admission so collection is independent of filesystem speed.
      pool.run = (command) => {
        submitted = JSON.parse(new TextDecoder().decode(command.input.payload));
        return deferred.promise;
      };
      let inputRef;
      let entriesRef;
      const operation = (() => {
        const input = {
          inputPath: "/synthetic/snapshot-input",
          ref: "refs/heads/snapshot",
          source: { root: "/synthetic" },
          entries: [{ path: "file.txt", type: "file", mode: 420, size: 0, sha256: "a".repeat(64) }],
        };
        inputRef = new WeakRef(input);
        entriesRef = new WeakRef(input.entries);
        return prepareWorkspaceTreeInput(input);
      })();
      let settled = false;
      const outcome = operation.then(
        () => { settled = true; return "unexpected success"; },
        error => { settled = true; return error.message; },
      );
      for (let index = 0; index < 4; index++) {
        await setImmediate();
        global.gc();
      }
      const retained = { input: inputRef.deref() !== undefined, entries: entriesRef.deref() !== undefined };
      const pending = !settled;
      deferred.reject(new Error("worker failed"));
      const failure = await outcome;
      await pool.close();
      process.stdout.write(JSON.stringify({ retained, pending, submitted, failure }));
    `,
    20_000,
    ["--expose-gc"],
  );
  expect(result).toEqual({
    retained: { input: false, entries: false },
    pending: true,
    submitted: {
      inputPath: "/synthetic/snapshot-input",
      ref: "refs/heads/snapshot",
      source: { root: "/synthetic" },
      entries: [{ path: "file.txt", type: "file", mode: 0o644, size: 0, sha256: "a".repeat(64) }],
    },
    failure: "worker failed",
  });
});

it("settles private Git-input staging before a cancelled tree read returns", async () => {
  const root = tempDirs.make("workspace-tree-input-cancel-");
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const controller = new AbortController();
  const content = Buffer.from("snapshot");
  const payload = new TextEncoder().encode(
    JSON.stringify({
      inputPath: path.join(root, "input"),
      ref: "refs/heads/snapshot",
      entries: [workspaceFile("file.txt", content)],
      source: { root, tree: "a".repeat(40) },
    }),
  );
  const outcome = runGitWorkerOperation(
    { type: "workspace.manifest.tree-input", input: { payload } },
    {
      inputBytes: payload.byteLength,
      signal: controller.signal,
      git: {
        text: async () => {
          throw new Error("Unexpected text Git request");
        },
        buffered: async (_cwd, args) => {
          const listing = args.includes("ls-tree");
          if (!listing) {
            expect(args[0]).toBe("cat-file");
            entered.resolve();
            await release.promise;
          }
          return {
            stdout: listing ? Buffer.from(`100644 blob ${"b".repeat(40)}\tfile.txt\0`) : content,
            stderr: Buffer.alloc(0),
            code: 0,
            signal: null,
            killed: false,
            termination: "exit",
          };
        },
      },
    },
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await Promise.race([
      entered.promise,
      outcome.then(() => {
        throw new Error("Tree read ended before its blob request");
      }),
    ]);
    controller.abort(new Error("cancel tree input"));
    release.resolve();
    expect(await outcome).toBeInstanceOf(Error);
    expect(await fs.readdir(root)).toEqual([]);
  } finally {
    controller.abort();
    release.resolve();
    await outcome;
  }
});

it("does not create or return an implicit hash memo for an uncached capture", async () => {
  const root = await fs.realpath(tempDirs.make("workspace-uncached-capture-"));
  await fs.writeFile(path.join(root, "input.txt"), "uncached");
  const payload = new TextEncoder().encode(JSON.stringify({ root, baseCommit: null }));
  const result = await runGitWorkerOperation(
    { type: "workspace.manifest.capture", input: { payload } },
    { inputBytes: payload.byteLength },
  );
  expect(result.value.manifest.entries).toHaveLength(1);
  expect(result.hashes).toEqual([]);
  expect(result.metrics).toEqual({
    contentHashCount: 0,
    memoHitCount: 0,
  });
});

it("captures eligible files outside the Gateway thread and returns the canonical bytes once", async () => {
  const root = await fs.realpath(tempDirs.make("workspace-worker-capture-"));
  const content = "worker computation";
  await fs.writeFile(path.join(root, "input.txt"), content);
  await fs.writeFile(path.join(root, "dist"), "generated output");
  await fs.mkdir(path.join(root, "preserved", "node_modules"), { recursive: true });
  const selection = {
    root,
    baseCommit: null,
    includePaths: new Set(["input.txt", "preserved", "dist"]),
    preserveDirectories: new Set(["preserved"]),
    gitIgnore: { paths: new Set(["dist"]), retainedPaths: new Set(["input.txt", "preserved"]) },
  };
  const lstat = fs.lstat.bind(fs);
  vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
    if (String(args[0]).startsWith(root + path.sep)) {
      throw new Error("Workspace metadata ran on the Gateway thread");
    }
    return await lstat(...args);
  });
  const memo = new Map<string, string>();
  const metrics = { contentHashCount: 0, memoHitCount: 0 };
  const capture = () =>
    withWorkspaceHashMemo(memo, () => captureWorkspaceManifest(selection), metrics);
  const first = await capture();
  expect(first.manifest.entries).toEqual([workspaceFile("input.txt", content)]);
  expect(first.manifest.directories).toEqual(["preserved"]);
  expect(Object.hasOwn(first, "rawManifest")).toBe(false);
  const snapshot = await withWorkspaceHashMemo(
    memo,
    () => captureWorkspaceSnapshot(selection),
    metrics,
  );
  expect({ manifest: snapshot.manifest, manifestRef: snapshot.manifestRef }).toEqual(first);
  expect(snapshot.manifestRef).toBe(`sha256:${digest(snapshot.rawManifest)}`);
  const document = await withWorkspaceHashMemo(
    memo,
    () => captureWorkspaceManifestDocument(selection),
    metrics,
  );
  expect(document).toEqual({
    manifestRef: snapshot.manifestRef,
    rawManifest: snapshot.rawManifest,
  });
  const reference = () =>
    withWorkspaceHashMemo(memo, () => captureWorkspaceManifestReference(selection), metrics);
  expect(await reference()).toBe(first.manifestRef);
  const empty = await captureWorkspaceManifest({ ...selection, includePaths: new Set<string>() });
  expect(empty.manifest).toMatchObject({ entries: [], directories: [] });
  expect(metrics).toMatchObject({ contentHashCount: 1, memoHitCount: 3 });
  await fs.unlink(path.join(root, "input.txt"));
  expect(await reference()).not.toBe(first.manifestRef);
});

it("authenticates both manifests before selecting changed transfer payloads", async () => {
  const entry = {
    path: "input.txt",
    type: "file" as const,
    mode: 0o644,
    size: 1,
    sha256: "a".repeat(64),
  };
  const base = encode([entry]);
  const current = encode([{ ...entry, sha256: "b".repeat(64) }]);
  const input = pair(base, current);
  const compared = await parseWorkspaceManifestPair(input);
  expect(compared).toMatchObject({
    changed: true,
    entries: [{ ...entry, sha256: "b".repeat(64) }],
  });
  await expect(
    parseWorkspaceManifestPair({ ...input, currentRaw: current.raw + " " }),
  ).rejects.toThrow("digest");
  await expect(parseWorkspaceManifestPair({ ...input, currentRaw: base.raw })).rejects.toThrow(
    "digest",
  );
});

async function refreshTrees(beforeRoot: string, afterRoot: string, temporaryRoot: string) {
  const trees: string[] = [];
  for (const root of [beforeRoot, afterRoot]) {
    await requireGit(root, ["init", "--quiet"]);
    await requireGit(root, ["add", "."]);
    if (root === afterRoot) {
      await requireGit(root, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${"a".repeat(40)},empty-submodule`,
      ]);
    }
    trees.push(await requireGit(root, ["write-tree"]));
  }
  await fs.writeFile(
    path.join(beforeRoot, ".git/objects/info/alternates"),
    path.join(afterRoot, ".git/objects") + "\n",
  );
  return { root: beforeRoot, beforeTree: trees[0]!, afterTree: trees[1]!, temporaryRoot };
}

it("prepares byte-exact base refresh contents while retaining saved workspace data", async () => {
  const root = tempDirs.make("workspace-base-refresh-");
  const beforeRoot = path.join(root, "before");
  const afterRoot = path.join(root, "after");
  await fs.mkdir(beforeRoot);
  await fs.mkdir(afterRoot);
  for (const directory of [beforeRoot, afterRoot]) {
    await fs.writeFile(path.join(directory, "unchanged.txt"), "source");
  }
  await fs.writeFile(path.join(beforeRoot, "main.txt"), "old");
  await fs.writeFile(path.join(beforeRoot, "removed.txt"), "gone");
  await fs.writeFile(path.join(afterRoot, "main.txt"), "new");
  await fs.chmod(path.join(afterRoot, "main.txt"), 0o755);
  await fs.writeFile(path.join(afterRoot, "added.txt"), "added");
  await fs.symlink("main.txt", path.join(afterRoot, "alias"));
  await fs.mkdir(path.join(afterRoot, ".artifacts/build-cache-inputs"), { recursive: true });
  await fs.writeFile(path.join(afterRoot, ".artifacts/build-cache-inputs/upstream.json"), "input");
  const savedInput = ".artifacts/build-cache-inputs/saved.json";
  const directories = [
    { path: ".artifacts", type: "directory", mode: 0o700 },
    { path: ".artifacts/build-cache-inputs", type: "directory", mode: 0o700 },
  ];
  const baseRaw = JSON.stringify({
    version: 1,
    baseCommit: "a".repeat(40),
    entries: [
      ...directories,
      workspaceFile(savedInput, "saved input"),
      workspaceFile("main.txt", "old"),
      workspaceFile("removed.txt", "gone"),
      workspaceFile("saved.txt", "local only"),
      workspaceFile("unchanged.txt", "guest edit"),
    ],
  });
  const baseRef = `sha256:${digest(baseRaw)}`;
  const baseCommit = "b".repeat(40);
  const expectedRaw = JSON.stringify({
    version: 1,
    baseCommit,
    entries: [
      ...directories,
      workspaceFile(savedInput, "saved input"),
      workspaceFile(".artifacts/build-cache-inputs/upstream.json", "input"),
      workspaceFile("added.txt", "added"),
      { path: "alias", type: "symlink", mode: 0o777, target: "main.txt" },
      { path: "empty-submodule", type: "directory", mode: 0o700 },
      { ...workspaceFile("main.txt", "new"), mode: 0o755 },
      workspaceFile("saved.txt", "local only"),
      workspaceFile("unchanged.txt", "guest edit"),
    ],
  });
  const refreshed = await prepareWorkspaceBaseRefresh({
    ...(await refreshTrees(beforeRoot, afterRoot, await fs.mkdtemp(path.join(root, "refresh-")))),
    baseCommit,
    baseRaw,
    baseRef,
    buildCacheInputs: [savedInput],
    action: "refresh_base",
  });
  expect(refreshed).toEqual({
    rawManifest: expectedRaw,
    manifestRef: `sha256:${digest(expectedRaw)}`,
    buildCacheInputs: [
      savedInput,
      ".artifacts/build-cache-inputs/upstream.json",
      "added.txt",
      "alias",
      "main.txt",
      "unchanged.txt",
    ],
  });
  const compared = await parseWorkspaceManifestPair({
    baseRaw,
    baseRef,
    currentRaw: refreshed.rawManifest,
    currentRef: refreshed.manifestRef,
  });
  expect(compared.current.baseCommit).toBe(baseCommit);
  expect(compared.entries.map((entry) => entry.path)).toEqual([
    ".artifacts/build-cache-inputs/upstream.json",
    "added.txt",
    "alias",
    "main.txt",
  ]);
});

it("rejects source integration that replaces a saved-only path", async () => {
  const beforeRoot = tempDirs.make("workspace-refresh-before-");
  const afterRoot = tempDirs.make("workspace-refresh-after-");
  await fs.writeFile(path.join(afterRoot, "saved.txt"), "upstream");
  const baseline = encode([workspaceFile("saved.txt", "local only")]);
  await expect(
    prepareWorkspaceBaseRefresh({
      ...(await refreshTrees(beforeRoot, afterRoot, tempDirs.make("workspace-refresh-result-"))),
      baseCommit: "b".repeat(40),
      baseRaw: baseline.raw,
      baseRef: baseline.ref,
      buildCacheInputs: [],
      action: "prepare_pr",
    }),
  ).rejects.toThrow(
    "The selected base conflicts with saved workspace data at saved.txt; move that saved file before retrying prepare_pr.",
  );
});

it.each(["subtree", "flat"])(
  "does not charge excluded Git %s paths to the refreshed manifest budget",
  async (shape) => {
    const root = tempDirs.make("workspace-refresh-excluded-");
    await requireGit(root, ["init", "--quiet"]);
    const blob = await requireGit(root, ["hash-object", "-w", "--stdin"], { input: "kept" });
    const beforeTree = await requireGit(root, ["mktree"], {
      input: `100644 blob ${blob}\tmain.txt\n`,
    });
    const excludedRecords = Array.from(
      { length: shape === "flat" ? 245_000 : MAX_WORKSPACE_INVENTORY_ENTRIES },
      (_, index) =>
        `100644 blob ${blob}\t${`file-${index}`.padEnd(220, "x")}${shape === "flat" ? ".pyc" : ""}\n`,
    ).join("");
    const excluded =
      shape === "flat"
        ? excludedRecords
        : `040000 tree ${await requireGit(root, ["mktree"], { input: excludedRecords })}\tnode_modules\n`;
    const afterTree = await requireGit(root, ["mktree"], {
      input: `100644 blob ${blob}\tmain.txt\n${excluded}`,
    });
    const baseline = encode([workspaceFile("main.txt", "kept")], "a".repeat(40));
    const expected = encode([workspaceFile("main.txt", "kept")], "b".repeat(40));
    const refreshed = await prepareWorkspaceBaseRefresh({
      root,
      beforeTree,
      afterTree,
      temporaryRoot: tempDirs.make("workspace-refresh-excluded-result-"),
      baseCommit: "b".repeat(40),
      baseRaw: baseline.raw,
      baseRef: baseline.ref,
      buildCacheInputs: [],
      action: "refresh_base",
    });
    expect(refreshed.rawManifest).toBe(expected.raw);
    expect(refreshed.manifestRef).toBe(expected.ref);
    expect(refreshed.buildCacheInputs).toEqual(["main.txt"]);
  },
);

it.each(["content", "symlink"])(
  "matches native checkout semantics for attribute %s changes",
  async (change) => {
    const beforeRoot = tempDirs.make("workspace-attributes-before-");
    const afterRoot = tempDirs.make("workspace-attributes-after-");
    for (const root of [beforeRoot, afterRoot]) {
      await fs.writeFile(
        path.join(root, "text.txt"),
        change === "symlink" && root === beforeRoot ? "one\r\ntwo\r\n" : "one\ntwo\n",
      );
      await fs.writeFile(path.join(root, "kept.txt"), "same");
      const attributes =
        "text.txt text eol=" + (change === "content" && root === beforeRoot ? "lf" : "crlf") + "\n";
      if (change === "symlink" && root === afterRoot) {
        await fs.symlink(attributes, path.join(root, ".gitattributes"));
      } else {
        await fs.writeFile(path.join(root, ".gitattributes"), attributes);
      }
    }
    const baseline = await captureWorkspaceManifestDocument({
      root: beforeRoot,
      baseCommit: "a".repeat(40),
    });
    const temporaryRoot = tempDirs.make("workspace-attributes-result-");
    const refreshed = await prepareWorkspaceBaseRefresh({
      ...(await refreshTrees(beforeRoot, afterRoot, temporaryRoot)),
      baseCommit: "b".repeat(40),
      baseRaw: baseline.rawManifest,
      baseRef: baseline.manifestRef,
      buildCacheInputs: [],
      action: "refresh_base",
    });
    const compared = await parseWorkspaceManifestPair({
      baseRaw: baseline.rawManifest,
      baseRef: baseline.manifestRef,
      currentRaw: refreshed.rawManifest,
      currentRef: refreshed.manifestRef,
    });
    expect(compared.current.entries).toContainEqual(workspaceFile("text.txt", "one\r\ntwo\r\n"));
    expect(compared.entries.some((entry) => entry.path === "text.txt")).toBe(change === "content");
    expect(compared.entries.some((entry) => entry.path === "kept.txt")).toBe(false);
  },
);

it("compares pristine workspace contents with the admitted build-cache policy", async () => {
  const canonicalRoot = tempDirs.make("workspace-pristine-canonical-");
  const projectionRoot = tempDirs.make("workspace-pristine-projection-");
  const input = ".artifacts/build-cache-inputs/source.txt";
  for (const root of [canonicalRoot, projectionRoot]) {
    await fs.mkdir(path.dirname(path.join(root, input)), { recursive: true });
    await fs.writeFile(path.join(root, input), "source");
    await fs.writeFile(path.join(root, "file.txt"), "same");
  }
  await fs.writeFile(path.join(canonicalRoot, "unadmitted.txt"), "host only");
  await fs.writeFile(
    path.join(projectionRoot, ".artifacts/build-cache-inputs/generated.txt"),
    "generated",
  );
  const canonical = {
    root: canonicalRoot,
    baseCommit: "a".repeat(40),
    includePaths: new Set([".artifacts", ".artifacts/build-cache-inputs", input, "file.txt"]),
    buildCacheInputs: new Set([input]),
  };
  const projection = {
    root: projectionRoot,
    baseCommit: "b".repeat(40),
    buildCacheInputs: new Set([input]),
  };
  const canonicalDocument = await captureWorkspaceManifestDocument(canonical);
  expect(await workspaceManifestPaths(canonicalDocument, [input])).toEqual(
    new Set([".artifacts", ".artifacts/build-cache-inputs", input, "file.txt"]),
  );
  const compare = async () =>
    workspaceSnapshotsEqual(canonicalDocument, await captureWorkspaceManifestDocument(projection), [
      input,
    ]);
  expect(await compare()).toBe(true);
  await fs.writeFile(path.join(projectionRoot, input), "changed source");
  expect(await compare()).toBe(false);
});

it("admits a large rebase against its original synchronization manifest", async () => {
  const entries = (prefix: string, count: number, hash: string) =>
    Array.from({ length: count }, (_, index) => ({
      path: `${prefix}-${index}.ts`,
      type: "file" as const,
      mode: 0o644,
      size: 16 * 1024,
      sha256: hash.repeat(64),
    }));
  // A rebase can leave Git clean while changing the full dispatched workspace.
  const base = encode(
    [...entries("modified", 18_407, "a"), ...entries("deleted", 3_103, "a")],
    "a".repeat(40),
  );
  const current = encode(
    [...entries("modified", 18_407, "b"), ...entries("added", 17_395, "b")],
    "a".repeat(40),
  );
  const result = await parseWorkspaceManifestPair(pair(base, current));
  expect(result.changed).toBe(true);
  expect(result.entries).toHaveLength(35_802);
  expect(
    result.entries.reduce((bytes, entry) => bytes + (entry.type === "file" ? entry.size : 0), 0),
  ).toBe(586_579_968);
});

it("admits a pair of manifests at the exact supported byte limit", async () => {
  // Keep this legal 128 MiB request outside the shared Vitest heap.
  const result = await runScript(`
      import { createHash } from "node:crypto";
      import { parseWorkspaceManifestPair } from ${JSON.stringify(adapterUrl.href)};
      import { MAX_WORKSPACE_MANIFEST_BYTES } from ${JSON.stringify(limitsUrl)};
      const body = JSON.stringify({ version: 1, baseCommit: null, entries: [] });
      const raw = body + " ".repeat(MAX_WORKSPACE_MANIFEST_BYTES - Buffer.byteLength(body));
      const ref = "sha256:" + createHash("sha256").update(raw).digest("hex");
      const result = await parseWorkspaceManifestPair({ baseRaw: raw, baseRef: ref, currentRaw: raw, currentRef: ref });
      process.stdout.write(JSON.stringify({ changed: result.changed, entries: result.entries }));
    `);
  expect(result).toEqual({ changed: false, entries: [] });
}, 60_000);

it("admits maximum legal path sets with a populated caller-owned hash memo", async () => {
  const root = tempDirs.make("workspace-path-boundary-");
  const memoUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.hashMemo).href;
  const result = await runScript(
    `
      import { createHash } from "node:crypto";
      import { captureWorkspaceSnapshot } from ${JSON.stringify(adapterUrl.href)};
      import { withWorkspaceHashMemo, MAX_WORKSPACE_HASH_MEMO_BYTES } from ${JSON.stringify(memoUrl)};
      import { MAX_WORKSPACE_INVENTORY_ENTRIES, MAX_WORKSPACE_MANIFEST_BYTES } from ${JSON.stringify(limitsUrl)};
      const root = ${JSON.stringify(root)};
        const paths = Array.from({ length: MAX_WORKSPACE_INVENTORY_ENTRIES }, (_, index) => String(index).padStart(6, "0").padEnd(224, "x") + "Ā");
        const jsonBytes = Buffer.byteLength(JSON.stringify({ version: 1, baseCommit: null, entries: paths.map(path => ({ path, type: "directory", mode: 0o700 })) }));
        if (jsonBytes > MAX_WORKSPACE_MANIFEST_BYTES) throw new Error("fixture paths exceed the supported manifest size");
        const digest = createHash("sha256").update("").digest("hex");
        const seeds = Array.from({ length: 60_000 }, (_, index) => ["gateway:123456789:" + (1000000000 + index) + ":0:1780000000000000000:1780000000000000000", digest]);
        const memoBytes = seeds.reduce((total, [identity, value]) => total + identity.length + value.length, 0);
        if (memoBytes > MAX_WORKSPACE_HASH_MEMO_BYTES) throw new Error("fixture memo exceeds its supported size");
        const memo = new Map(seeds);
        const snapshot = await withWorkspaceHashMemo(memo, () => captureWorkspaceSnapshot({ root, baseCommit: null, includePaths: new Set(paths), preserveDirectories: new Set(paths) }));
        const unchanged = memo.size === seeds.length && seeds.every(([identity, value]) => memo.get(identity) === value);
        const canonical = snapshot.manifestRef === "sha256:" + createHash("sha256").update(snapshot.rawManifest).digest("hex");
        process.stdout.write(JSON.stringify({ entries: snapshot.manifest.entries.length, directories: snapshot.manifest.directories.length, unchanged, canonical, jsonBytes, memoBytes }));
    `,
    120_000,
  );
  expect(result).toEqual({
    entries: 0,
    directories: 0,
    unchanged: true,
    canonical: true,
    jsonBytes: 67_000_043,
    memoBytes: 8_040_000,
  });
}, 120_000);

it.each(["comparison", "overlay"] as const)(
  "admits maximum-entry decoded manifests for %s without an estimated-size rejection",
  async (operation) => {
    const stagingUrl = resolveRuntimeWorkerUrl(workspaceProcessTestEntrypoints.resultStaging).href;
    const result = await runScript(`
        import { createHash } from "node:crypto";
        import { overlayWorkspaceManifest } from ${JSON.stringify(adapterUrl.href)};
        import { workerWorkspaceTransferPaths } from ${JSON.stringify(stagingUrl)};
        import { MAX_WORKSPACE_INVENTORY_ENTRIES, MAX_WORKSPACE_MANIFEST_BYTES } from ${JSON.stringify(limitsUrl)};
        const digest = createHash("sha256").update("").digest("hex");
        const base = { version: 1, baseCommit: null, entries: Array.from({ length: MAX_WORKSPACE_INVENTORY_ENTRIES }, (_, index) => ({
          path: String(index).padStart(6, "0").padEnd(140, "x") + "Ā", type: "file", mode: 0o644, size: 0, sha256: digest,
        })) };
        const jsonBytes = Buffer.byteLength(JSON.stringify(base));
        if (jsonBytes > MAX_WORKSPACE_MANIFEST_BYTES) throw new Error("fixture is not a supported manifest");
        const copy = () => ({ ...base, entries: base.entries.map(entry => ({ ...entry })) });
        const current = copy();
        current.entries.at(-1).mode = 0o755;
        const paths = ${JSON.stringify(operation)} === "comparison" ? workerWorkspaceTransferPaths(current, base) : [];
        const output = ${JSON.stringify(operation)} === "comparison"
          ? { changed: paths.length > 0, count: paths.length, mode: current.entries.find(entry => entry.path === paths[0])?.mode }
          : await overlayWorkspaceManifest(base, copy(), current).then(result => ({ changed: true, count: result.manifest.entries.length, mode: result.manifest.entries.at(-1)?.mode }));
        process.stdout.write(JSON.stringify({ ...output, jsonBytes }));
      `);
    expect(result).toEqual({
      changed: true,
      count: operation === "comparison" ? 1 : 250_000,
      mode: 0o755,
      jsonBytes: 66_000_043,
    });
  },
  60_000,
);
