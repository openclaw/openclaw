import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { requireGit, requireGitBuffer } from "../../agents/worktrees/git.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import * as commandRuntime from "../../process/exec.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { raceNodeWorkerOperation } from "./node-worker-abort.js";
import { workspaceFile } from "./workspace-manifest-fixtures.test-support.js";
import { loadStagedWorkspaceManifest } from "./workspace-manifest-worker.js";
import {
  serializeWorkerWorkspaceManifest,
  type WorkerWorkspaceManifestEntry,
} from "./workspace-manifest.js";
import { updateWorkspaceResultRefs } from "./workspace-result-git.js";
import { materializeStagedWorkerWorkspace } from "./workspace-result-inventory.runtime.js";
import {
  deleteWorkerWorkspaceResultCleanupRefs,
  hasWorkerWorkspaceResultRef,
  moveStagedWorkerWorkspaceResultToCleanup,
  preparedWorkerWorkspaceResultRef,
  withStagedWorkerWorkspaceResult,
  workerWorkspaceResultRef,
  workerWorkspaceResultStaging,
} from "./workspace-result-staging.js";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, availableParallelism: vi.fn(actual.availableParallelism) };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(os.availableParallelism).mockReset();
  await drainGlobalSingletonLifecycleState();
  vi.unstubAllEnvs();
});

const manifestRef = (raw: string) => `sha256:${createHash("sha256").update(raw).digest("hex")}`;
const manifest = (entries: WorkerWorkspaceManifestEntry[]) =>
  serializeWorkerWorkspaceManifest({ version: 1, baseCommit: null, entries });
type FixtureOptions = {
  largeFileBytes?: number;
  objectFormat?: "sha1" | "sha256";
  linked?: boolean;
};
function flipByte(bytes: Buffer, index: number, mask = 0xff) {
  bytes[index] = bytes[index]! ^ mask;
  return bytes;
}

function holdCommitReads() {
  const held = { entered: createDeferredCore(), release: createDeferredCore(), reads: 0 };
  const run = commandRuntime.runCommandBuffered;
  vi.spyOn(commandRuntime, "runCommandBuffered").mockImplementation(async (argv, options) => {
    if (argv.includes("cat-file") && argv.includes("commit")) {
      held.reads++;
      held.entered.resolve();
      await raceNodeWorkerOperation(held.release.promise, options?.signal);
    }
    return run(argv, options);
  });
  return held;
}

function corruptBatch(
  repository: string,
  corrupt: (bytes: Buffer) => Buffer,
  matches = (args: string[]) => args.includes("--batch"),
) {
  const runBuffered = commandRuntime.runCommandBuffered;
  const transform = vi.fn(corrupt);
  vi.spyOn(commandRuntime, "runCommandBuffered").mockImplementation(async (argv, options) => {
    const result = await runBuffered(argv, options);
    if (
      argv[argv.indexOf("-C") + 1] === repository &&
      matches(argv.slice(argv.indexOf("-C") + 2))
    ) {
      return { ...result, stdout: transform(Buffer.from(result.stdout)) };
    }
    return result;
  });
  return transform;
}

const git = (root: string, args: string[]) =>
  requireGit(root, ["-c", "core.longpaths=true", ...args], { timeoutMs: 10_000 });

it.skipIf(process.platform === "win32")(
  "contains stored-result aliases across read batches",
  async () => {
    const root = tempDirs.make("workspace-staged-aliases-");
    const repository = path.join(root, "repository");
    const stagingRoot = path.join(root, "stage");
    await fs.mkdir(repository);
    await fs.mkdir(stagingRoot);
    await git(repository, ["init", "--quiet", "--template="]);
    const marker = "stored-result-proof\n";
    const blob = async (content: string) =>
      (
        await requireGitBuffer(repository, ["hash-object", "-w", "--stdin"], {
          input: Buffer.from(content),
        })
      )
        .toString("utf8")
        .trim();
    const objectIds = new Map(
      await Promise.all(
        [".", "up0/..", "", "up1", marker].map(
          async (content) => [content, await blob(content)] as const,
        ),
      ),
    );
    const changedEntries: WorkerWorkspaceManifestEntry[] = [
      { path: "up0", type: "symlink", mode: 0o777, target: "." },
      { path: "up1", type: "symlink", mode: 0o777, target: "up0/.." },
      ...Array.from({ length: 253 }, (_, i) => workspaceFile(`v${String(i).padStart(3, "0")}`, "")),
      { path: "zz\ud800", type: "symlink", mode: 0o777, target: "up1" },
      workspaceFile("zz\ud801/proof.txt", marker),
    ];
    const objectsByPath = new Map(
      changedEntries.map((entry) => [
        entry.path,
        {
          mode: entry.type === "symlink" ? "120000" : "100644",
          objectId: objectIds.get(
            entry.type === "symlink" ? entry.target : entry.size ? marker : "",
          )!,
        },
      ]),
    );
    // An already-admitted inventory can contain filesystem aliases. The final file
    // lands in the next bounded Git read, after the aliased link's batch.
    await expect(
      materializeStagedWorkerWorkspace(repository, stagingRoot, {
        changedEntries,
        objectsByPath,
      }),
    ).rejects.toThrow();
    await expect(fs.readFile(path.join(root, "proof.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

async function stagedFixture(
  fileCount = 64,
  { largeFileBytes = 0, objectFormat = "sha1", linked = false }: FixtureOptions = {},
) {
  const root = await fs.realpath(tempDirs.make("workspace-staged-reads-"));
  let repository = path.join(
    root,
    linked
      ? (process.platform === "win32" ? "repository-" : "repository-\n").padEnd(
          190 - root.length - 1,
          "r",
        )
      : "repository",
  );
  const input = path.join(root, "input");
  await Promise.all([fs.mkdir(repository), fs.mkdir(input)]);
  if (objectFormat === "sha256" || linked) {
    await git(repository, ["init", "--quiet", "--template=", `--object-format=${objectFormat}`]);
  }
  if (linked) {
    await git(repository, ["config", "core.longpaths", "false"]);
    await git(repository, [
      "-c",
      "user.name=Workspace Test",
      "-c",
      "user.email=workspace@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "base",
    ]);
    const linkedRoot = path.join(
      root,
      process.platform === "win32" ? "linked-result-worktree" : "linked\nresult-worktree",
    );
    await git(repository, ["worktree", "add", "--quiet", "--detach", "--", linkedRoot, "HEAD"]);
    vi.stubEnv("GIT_COMMON_DIR", path.relative(linkedRoot, path.join(repository, ".git")));
    repository = linkedRoot;
  }
  const originalHead = linked ? await git(repository, ["rev-parse", "HEAD"]) : undefined;
  const files = new Map<string, Buffer>();
  for (let index = 0; index < fileCount; index++) {
    files.set(`file-${String(index).padStart(3, "0")}.txt`, Buffer.from(`payload ${index}\n`));
  }
  const binaryPath = process.platform === "win32" ? "binary.bin" : "binary\nname.bin";
  files.set(binaryPath, Buffer.from([0, 10, 255, 13, 10, 0, 65]));
  files.set("executable.sh", Buffer.from("#!/bin/sh\nexit 0\n"));
  if (largeFileBytes) {
    files.set("large.bin", Buffer.alloc(largeFileBytes, 0x5a));
  }
  const entries: WorkerWorkspaceManifestEntry[] = [];
  for (const [entryPath, content] of files) {
    const target = path.join(input, entryPath);
    await fs.writeFile(target, content, { mode: entryPath === "executable.sh" ? 0o755 : 0o644 });
    const mode = (await fs.stat(target)).mode & 0o111 ? 0o755 : 0o644;
    entries.push({ ...workspaceFile(entryPath, content), mode });
  }
  if (process.platform !== "win32") {
    await fs.symlink(binaryPath, path.join(input, "current-link"));
    entries.push({ path: "current-link", type: "symlink", mode: 0o777, target: binaryPath });
  }
  const baseManifestRaw = manifest([]);
  const currentManifestRaw = manifest(entries);
  const publishedRef = workerWorkspaceResultRef("read-batch");
  const stagedResultRef = linked ? preparedWorkerWorkspaceResultRef(publishedRef) : publishedRef;
  const commit = await workerWorkspaceResultStaging.stageWorkerWorkspaceResult({
    root: repository,
    stagingRoot: input,
    stagedResultRef,
    baseManifestRaw,
    currentManifestRaw,
    baseManifestRef: manifestRef(baseManifestRaw),
    currentManifestRef: manifestRef(currentManifestRaw),
  });
  return {
    read: (use: Parameters<typeof withStagedWorkerWorkspaceResult>[1]) =>
      withStagedWorkerWorkspaceResult({ root: repository, stagedResultRef }, use),
    repository,
    stagedResultRef,
    publishedRef,
    originalHead,
    commit,
    files,
    binaryPath,
  };
}

it("joins only matching pending staged reads and forgets settled results", async () => {
  const fixture = await stagedFixture(0);
  const peer = path.join(tempDirs.make("workspace-staged-peer-"), "repository");
  await fs.cp(fixture.repository, peer, { recursive: true });
  const secondRef = workerWorkspaceResultRef("second-read");
  await git(fixture.repository, ["update-ref", secondRef, fixture.commit]);
  const held = holdCommitReads();
  const read = (
    root = fixture.repository,
    ref = fixture.stagedResultRef,
    signal?: AbortSignal,
    buildCacheInputs?: string[],
  ) => loadStagedWorkspaceManifest(root, ref, signal, buildCacheInputs);
  const controller = new AbortController();
  const operations = [read()];
  try {
    await held.entered.promise;
    operations.push(read(fixture.repository, fixture.stagedResultRef, undefined, []));
    operations.push(read());
    operations.push(read(peer));
    operations.push(read(fixture.repository, secondRef));
    operations.push(read(fixture.repository, fixture.stagedResultRef, controller.signal));
    operations.push(read());
    operations.push(read(fixture.repository, fixture.stagedResultRef, controller.signal));
    const config = path.join(tempDirs.make("workspace-staged-config-"), "config");
    await fs.writeFile(config, "[core]\n\tlogAllRefUpdates = false\n");
    const previousConfig = process.env.GIT_CONFIG_GLOBAL;
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    operations.push(read());
    vi.stubEnv("GIT_CONFIG_GLOBAL", previousConfig);
    operations.push(read());
    held.release.resolve();
    const snapshots = await Promise.all(operations);
    expect(held.reads).toBe(6);
    for (const snapshot of snapshots) {
      expect(snapshot.changedEntries.map((entry) => entry.path)).toContain("executable.sh");
    }
    await read();
    expect(held.reads).toBe(7);
  } finally {
    held.release.resolve();
    await Promise.allSettled(operations);
  }
});

it.each([2, 4])("isolates ref mutations and old settlement with %i CPUs", async (cores) => {
  vi.mocked(os.availableParallelism).mockReturnValue(cores);
  const fixture = await stagedFixture(0);
  const oldEntered = createDeferredCore();
  const newEntered = createDeferredCore();
  const releaseOld = createDeferredCore();
  const releaseNew = createDeferredCore();
  const runBuffered = commandRuntime.runCommandBuffered;
  let reads = 0;
  vi.spyOn(commandRuntime, "runCommandBuffered").mockImplementation(async (argv, options) => {
    const result = await runBuffered(argv, options);
    if (argv.includes("cat-file") && argv.includes("commit")) {
      reads++;
      if (reads > 1) {
        newEntered.resolve();
        await releaseNew.promise;
      }
    } else if (argv.includes("ls-tree")) {
      oldEntered.resolve();
      await releaseOld.promise;
    }
    return result;
  });
  const read = () => loadStagedWorkspaceManifest(fixture.repository, fixture.stagedResultRef);
  const first = read();
  const operations: Promise<unknown>[] = [first];
  try {
    await oldEntered.promise;
    await updateWorkspaceResultRefs(fixture.repository, [{ ref: fixture.stagedResultRef }]);
    const second = read();
    operations.push(second);
    releaseOld.resolve();
    expect((await first).changedEntries.length).toBeGreaterThan(0);
    await newEntered.promise;
    const third = read();
    operations.push(third);
    const outcomes = Promise.allSettled([second, third]);
    releaseNew.resolve();
    expect(await outcomes).toEqual([
      { status: "rejected", reason: expect.any(Error) },
      { status: "rejected", reason: expect.any(Error) },
    ]);
    expect(reads).toBe(2);
  } finally {
    releaseOld.resolve();
    releaseNew.resolve();
    await Promise.allSettled(operations);
  }
});

it("isolates cancellation and releases failed staged reads for retry", async () => {
  const fixture = await stagedFixture(0);
  const held = holdCommitReads();
  const controller = new AbortController();
  const cancelled = loadStagedWorkspaceManifest(
    fixture.repository,
    fixture.stagedResultRef,
    controller.signal,
  );
  const cancelledOutcome = Promise.allSettled([cancelled]);
  const operations: Promise<unknown>[] = [cancelledOutcome];
  try {
    await held.entered.promise;
    const independent = loadStagedWorkspaceManifest(fixture.repository, fixture.stagedResultRef);
    operations.push(independent);
    controller.abort(new Error("staged read owner cancelled"));
    expect(await cancelledOutcome).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({ message: "staged read owner cancelled" }),
      },
    ]);
    held.release.resolve();
    expect((await independent).changedEntries.length).toBeGreaterThan(0);
    expect(held.reads).toBe(2);
    const missing = workerWorkspaceResultRef("not-created-yet");
    await expect(loadStagedWorkspaceManifest(fixture.repository, missing)).rejects.toThrow();
    await git(fixture.repository, ["update-ref", missing, fixture.commit]);
    expect(
      (await loadStagedWorkspaceManifest(fixture.repository, missing)).changedEntries.length,
    ).toBeGreaterThan(0);
    expect(held.reads).toBe(4);
  } finally {
    held.release.resolve();
    await Promise.allSettled(operations);
  }
});

it.each<[number, number, FixtureOptions]>([
  [64, 4, { linked: true }],
  [300, 6, {}],
  [0, 4, { largeFileBytes: 64 * 1024 * 1024 }],
  [0, 4, { objectFormat: "sha256" }],
])(
  "materializes %i files with at most %i Git reads (%j)",
  async (fileCount, maxReads, fixtureOptions) => {
    const fixture = await stagedFixture(fileCount, fixtureOptions);
    const gitReads: string[][] = [];
    const runBuffered = commandRuntime.runCommandBuffered;
    vi.spyOn(commandRuntime, "runCommandBuffered").mockImplementation(async (argv, options) => {
      if (argv[argv.indexOf("-C") + 1] === fixture.repository) {
        gitReads.push(argv.slice(argv.indexOf("-C") + 2, argv.indexOf("-C") + 4));
      }
      return await runBuffered(argv, options);
    });
    let stagingRoot = "";
    const rm = fs.rm;
    using _ = vi.spyOn(fs, "rm").mockImplementation((target, options) => {
      if (String(target) === stagingRoot && options?.recursive) {
        throw new Error("Bulk staged cleanup entered the Gateway libuv pool");
      }
      return rm(target, options);
    });
    await fixture.read(async (snapshot) => {
      stagingRoot = snapshot.stagingRoot;
      expect((await fs.readdir(stagingRoot)).toSorted()).toEqual(
        [
          ...fixture.files.keys(),
          ...(process.platform === "win32" ? [] : ["current-link"]),
        ].toSorted(),
      );
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(1024);
      expect(snapshot.changedEntryCount).toBe(
        fixture.files.size + Number(process.platform !== "win32"),
      );
      expect(snapshot.current).toEqual({ baseCommit: null });
      for (const [name, bytes] of fixture.files) {
        const target = path.join(stagingRoot, name);
        assert.deepStrictEqual(await fs.readFile(target), bytes);
        if (process.platform !== "win32") {
          expect((await fs.stat(target)).mode & 0o777).toBe(
            name === "executable.sh" ? 0o755 : 0o644,
          );
        }
      }
      if (process.platform !== "win32") {
        expect(await fs.readlink(path.join(stagingRoot, "current-link"))).toBe(fixture.binaryPath);
      }
    });
    await expect(fs.stat(stagingRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(gitReads.length, JSON.stringify(gitReads)).toBeLessThanOrEqual(maxReads);
    if (fixtureOptions.linked) {
      const root = fixture.repository;
      const refParams = (stagedResultRef: string) => ({ root, stagedResultRef });
      const hasRef = (ref: string) => hasWorkerWorkspaceResultRef(refParams(ref));
      await updateWorkspaceResultRefs(fixture.repository, [
        { ref: fixture.publishedRef, objectId: fixture.commit },
        { ref: fixture.stagedResultRef },
      ]);
      await expect(hasRef(fixture.stagedResultRef)).resolves.toBe(false);
      const cleanupRef = await moveStagedWorkerWorkspaceResultToCleanup(
        refParams(fixture.publishedRef),
      );
      await expect(hasRef(cleanupRef)).resolves.toBe(true);
      await deleteWorkerWorkspaceResultCleanupRefs({ root: fixture.repository });
      await expect(hasRef(cleanupRef)).resolves.toBe(false);
      expect(await fs.readdir(fixture.repository)).toEqual([".git"]);
      expect(await git(fixture.repository, ["rev-parse", "HEAD"])).toBe(fixture.originalHead);
      expect(await git(fixture.repository, ["config", "--local", "--get", "core.longpaths"])).toBe(
        "false",
      );
    }
  },
);

it.each(
  (["oid", "type", "size", "digest", "truncated", "trailing", "symlink"] as const).filter(
    (corruption) => corruption !== "symlink" || process.platform !== "win32",
  ),
)(
  "rejects a batch with invalid %s before writing staged files and cleans its temporary directory",
  async (corruption) => {
    const fixture = await stagedFixture(0);
    const corrupted = corruptBatch(fixture.repository, (bytes) => {
      const headerEnd = bytes.indexOf(0x0a);
      expect(headerEnd).toBeGreaterThan(0);
      switch (corruption) {
        case "oid":
          bytes[0] = bytes[0] === 0x30 ? 0x31 : 0x30;
          return bytes;
        case "type":
          bytes.write("tree", bytes.indexOf(" blob ") + 1);
          return bytes;
        case "size":
          return Buffer.concat([
            Buffer.from(bytes.subarray(0, headerEnd).toString("utf8").replace(/\d+$/u, "0")),
            bytes.subarray(headerEnd),
          ]);
        case "digest":
          return flipByte(bytes, headerEnd + 1);
        case "truncated":
          return bytes.subarray(0, -1);
        case "trailing":
          return Buffer.concat([bytes, Buffer.from([0])]);
        case "symlink": {
          const target = bytes.indexOf(fixture.binaryPath);
          expect(target).toBeGreaterThan(0);
          return flipByte(bytes, target, 1);
        }
        default:
          throw new Error("Unexpected corruption fixture");
      }
    });
    const temporary = vi.spyOn(fs, "mkdtemp");
    const use = vi.fn(async () => {});
    await expect(fixture.read(use)).rejects.toThrow(
      corruption === "symlink" ? "payload is invalid: current-link" : "payload",
    );
    expect(corrupted).toHaveBeenCalledOnce();
    expect(use).not.toHaveBeenCalled();
    expect(temporary).toHaveBeenCalledOnce();
    const created = temporary.mock.results[0];
    assert(created?.type === "return", "Staging did not create its temporary directory");
    await expect(fs.stat(await created.value)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("authenticates the singleton blob returned by checkpoint previews", async () => {
  const fixture = await stagedFixture(0);
  const corrupted = corruptBatch(
    fixture.repository,
    (stdout) => flipByte(stdout, stdout.indexOf(0x0a) + 1),
    (args) => args[0] === "cat-file" && args[1] === "--batch",
  );
  await expect(
    runGitWorkerOperation({
      type: "workspace.artifacts",
      input: {
        root: fixture.repository,
        ref: fixture.stagedResultRef,
        previewPath: fixture.binaryPath,
      },
    }),
  ).rejects.toThrow("payload is invalid");
  expect(corrupted).toHaveBeenCalledOnce();
});
