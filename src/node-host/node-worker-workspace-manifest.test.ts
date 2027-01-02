import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { commandResult } from "../agents/github-identity.test-support.js";
import { parseRemoteWorkspaceManifestEnvelope } from "../gateway/worker-environments/workspace-hash-memo.js";
import { useAgedWorkspaceHashClock } from "../gateway/worker-environments/workspace-hash-memo.test-support.js";
import { computeWorkspaceManifest } from "../gateway/worker-environments/workspace-manifest-worker.js";
import {
  createRemoteWorkspaceManifestScript,
  parseRemoteWorkspaceManifestScript,
  REMOTE_WORKSPACE_MANIFEST_JS,
} from "../gateway/worker-environments/workspace-sync-scripts.js";
import * as gitExec from "../infra/git-exec.js";
import * as exec from "../process/exec.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  NODE_WORKSPACE_DRAIN_COMMAND,
  parseNodeWorkerWorkspaceExecInput,
} from "../worker/node-workspace-protocol.js";
import {
  fileEntry,
  manifestFixture,
  writeManifest,
} from "./node-worker-transfer-client.fixture.test-support.js";
import { captureManifest, readWorkspaceManifest } from "./node-worker-workspace-commands.js";
import { hashNodeWorkerWorkspaceComponent } from "./node-worker-workspace-identity.js";
import { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
useAgedWorkspaceHashClock();
const command = ["node", "-e", REMOTE_WORKSPACE_MANIFEST_JS];
afterEach(() => vi.restoreAllMocks());

const rejectChild = () =>
  vi.spyOn(exec, "runCommandWithTimeout").mockRejectedValue(new Error("unexpected child"));

async function fixture() {
  const home = tempDirs.make("node-manifest-capture-");
  const runtime = new NodeWorkerWorkspaceRuntime({
    root: path.join(home, "node"),
    env: { ...process.env, HOME: home },
  });
  const identity = {
    gatewayNamespace: "gateway-1",
    environmentId: "environment-1",
    sessionId: "session-1",
    generation: 1,
  };
  const { workspaceDir } = await runtime.exec({
    ...identity,
    argv: [NODE_WORKSPACE_DRAIN_COMMAND],
  });
  await fs.mkdir(workspaceDir, { recursive: true });
  const argv = (args = ["", "all", "memo-v1"]) => [...command, workspaceDir, ...args];
  const capture = (args?: string[], signal?: AbortSignal, input = args ? undefined : "[]") =>
    runtime.exec(
      parseNodeWorkerWorkspaceExecInput(JSON.stringify({ ...identity, argv: argv(args), input })),
      signal,
    );
  return {
    home,
    runtime,
    identity,
    workspaceDir,
    capture,
    manifest: async (memo = "[]") => {
      const result = await capture(undefined, undefined, memo);
      expect(result).toMatchObject({ code: 0, termination: "exit", workspaceDir });
      return parseRemoteWorkspaceManifestEnvelope(result.stdout);
    },
    runStandalone: (args = ["", "all"], homeDir = home) =>
      exec.runCommandWithTimeout(
        [
          process.execPath,
          fileURLToPath(
            new URL("./node-worker-workspace-manifest.generated.worker.mjs", import.meta.url),
          ),
          ...argv(args).slice(3),
        ],
        {
          baseEnv: { ...process.env, HOME: homeDir },
          timeoutMs: 10_000,
        },
      ),
  };
}

describe("resident node manifest capture", () => {
  it("reuses an exact eligible witness without a file-hash memo and notices edits and new paths", async () => {
    const { home, workspaceDir } = await fixture();
    await exec.runExec("git", ["-C", workspaceDir, "init", "--quiet"]);
    const file = path.join(workspaceDir, "file.txt");
    await fs.writeFile(file, "before");
    const capture = async (maxHashMemoBytes = 2) =>
      parseRemoteWorkspaceManifestEnvelope(
        await computeWorkspaceManifest({
          type: "workspace.manifest.remote-capture",
          input: {
            argv: [workspaceDir, "a".repeat(40), "eligible", "memo-v1"],
            home,
            memo: "[]",
            maxHashMemoBytes,
          },
        }),
      );
    const first = await capture();
    expect(first.memo).toEqual([]);
    expect(first.metrics.contentHashCount).toBe(1);
    const unchanged = await capture();
    expect(unchanged.manifestRef).toBe(first.manifestRef);
    expect(unchanged.metrics.contentHashCount).toBe(0);
    const widerMemo = await capture(8192);
    expect(widerMemo.manifestRef).toBe(first.manifestRef);
    expect(widerMemo.memo).toHaveLength(1);
    const narrowMemo = await capture();
    expect(narrowMemo.manifestRef).toBe(first.manifestRef);
    expect(narrowMemo.memo).toEqual([]);
    expect((await capture()).metrics.contentHashCount).toBe(0);
    const before = await fs.stat(file);
    await fs.writeFile(file, "after!");
    await fs.utimes(file, before.atime, before.mtime);
    const edited = await capture();
    expect(edited.manifestRef).not.toBe(first.manifestRef);
    expect(edited.metrics.contentHashCount).toBe(1);
    await fs.writeFile(path.join(workspaceDir, "new.txt"), "new input");
    const added = await capture();
    expect(added.manifestRef).not.toBe(edited.manifestRef);
    await fs.rm(file);
    const removed = await capture();
    expect(removed.manifestRef).not.toBe(added.manifestRef);
    const excludes = path.join(home, "external-excludes");
    await fs.writeFile(excludes, "new.txt\n");
    await exec.runExec("git", ["-C", workspaceDir, "config", "core.excludesFile", excludes]);
    expect((await capture()).manifestRef).not.toBe(removed.manifestRef);
  });

  it("captures, memoizes, and detects small edits through parsed workspace exec without spawning", async () => {
    const { manifest: capture, runtime, identity, workspaceDir } = await fixture();
    rejectChild();
    const file = path.join(workspaceDir, "file.txt");
    await fs.writeFile(file, "before");
    const first = await capture();
    expect(first.metrics.contentHashCount).toBe(1);
    const second = await capture(JSON.stringify(first.memo));
    expect(second.manifestRef).toBe(first.manifestRef);
    // The resident witness may serve this exact request from its stat witness
    // instead of the script's memo, and a filesystem whose ctime is not reusable
    // hashes again, so only the memo hit is deterministic here.
    expect(second.metrics.memoHitCount).toBeLessThanOrEqual(1);
    const bounded = createRemoteWorkspaceManifestScript(8192);
    const boundedArgv = [...command.slice(0, 2), bounded, workspaceDir, "", "all", "memo-v1"];
    const boundedFirst = parseRemoteWorkspaceManifestEnvelope(
      (
        await runtime.exec({
          ...identity,
          argv: boundedArgv,
          input: "[]",
        })
      ).stdout,
    );
    expect(boundedFirst.manifestRef).toBe(first.manifestRef);
    await fs.writeFile(file, "after - different size");
    const changed = await capture(JSON.stringify(second.memo));
    expect(changed.manifestRef).not.toBe(first.manifestRef);
    expect(changed.metrics.contentHashCount).toBe(1);
    await fs.rm(file);
    expect((await capture(JSON.stringify(changed.memo))).manifestRef).not.toBe(changed.manifestRef);
  });

  it("returns a failed workspace exec for capture errors instead of rejecting the request", async () => {
    const { home, runtime, identity } = await fixture();
    const workspaceDir = path.join(
      home,
      "node",
      identity.gatewayNamespace,
      "workspaces",
      hashNodeWorkerWorkspaceComponent(identity.environmentId, 16),
      hashNodeWorkerWorkspaceComponent(identity.sessionId, 32),
      String(identity.generation),
    );
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "file.txt"), "before");
    const published = await runtime.exec({
      ...identity,
      argv: [...command, workspaceDir, "", "all", "memo-v1"],
      input: "[]",
    });
    expect(published).toMatchObject({ code: 0, termination: "exit" });
    const publishedDigest = parseRemoteWorkspaceManifestEnvelope(
      published.stdout,
    ).manifestRef.slice("sha256:".length);
    const manifestDir = path.join(path.dirname(workspaceDir), ".openclaw-worker", "manifests");
    const manifestPath = path.join(manifestDir, `${publishedDigest}.json`);
    const original = await fs.readFile(manifestPath);
    await fs.writeFile(manifestPath, "corrupted manifest");
    const failed = await runtime.exec({
      ...identity,
      argv: [...command, workspaceDir, "", "all", publishedDigest, "memo-v1"],
      input: "[]",
    });
    expect(failed).toMatchObject({ code: 1, termination: "exit", killed: false, signal: null });
    expect(failed.stderr).toContain("prior workspace manifest digest mismatch");
    expect(failed.stderr.length).toBeLessThanOrEqual(16 * 1024);
    await fs.writeFile(manifestPath, original);
    expect(
      (
        await runtime.exec({
          ...identity,
          argv: [...command, workspaceDir, "", "all", publishedDigest, "memo-v1"],
          input: "[]",
        })
      ).code,
    ).toBe(0);
  });

  it("uses the same canonical bytes for transfer capture and the standalone transport", async () => {
    const { home, workspaceDir, runStandalone } = await fixture();
    await fs.writeFile(path.join(workspaceDir, "script.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.mkdir(path.join(workspaceDir, "empty"));
    if (process.platform !== "win32") {
      await fs.symlink("script.sh", path.join(workspaceDir, "alias"));
    }
    const { manifestRef: emptyRef } = manifestFixture();
    const memo = new Map<string, string>();
    const native = await captureManifest({
      mode: "all",
      workspaceDir,
      manifestHome: home,
      baseCommit: null,
      referenceManifestRef: emptyRef,
      hashMemo: memo,
    });
    const child = await runStandalone();
    expect(child).toMatchObject({ code: 0, stdout: `${native}\n` });
    expect(memo.size).toBe(1);
    for (const maxHashMemoBytes of [2, 8192, 2]) {
      const captured = parseRemoteWorkspaceManifestEnvelope(
        await computeWorkspaceManifest({
          type: "workspace.manifest.remote-capture",
          input: {
            argv: [workspaceDir, "", "all", "memo-v1"],
            home,
            memo: "[]",
            maxHashMemoBytes,
          },
        }),
      );
      expect(captured.manifestRef).toBe(native);
      expect(captured.memo).toHaveLength(maxHashMemoBytes === 2 ? 0 : 1);
    }
  });

  it("rejects escaping symlinks and cancellation before capture", async () => {
    const { capture, workspaceDir } = await fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(capture(undefined, controller.signal)).rejects.toThrow();
    if (process.platform !== "win32") {
      await fs.symlink("../outside", path.join(workspaceDir, "escape"));
      await expect(capture()).rejects.toThrow("escapes");
    }
  });

  it("keeps initial Git admission distinct from authored checkpoint results without a manifest child", async () => {
    const { capture, workspaceDir, runStandalone } = await fixture();
    const homeDir = path.dirname(workspaceDir);
    const baseCommit = "a".repeat(40);
    await fs.writeFile(path.join(workspaceDir, ".gitignore"), "*.ignored\ndist/\n.artifacts/\n");
    await fs.writeFile(path.join(workspaceDir, "keep.ignored"), "retained");
    await fs.writeFile(path.join(workspaceDir, "new.ignored"), "private");
    await fs.mkdir(path.join(workspaceDir, ".artifacts"));
    await fs.writeFile(path.join(workspaceDir, ".artifacts", "proof.txt"), "authored");
    await fs.writeFile(path.join(workspaceDir, "new.txt"), "new");
    expect(
      (await exec.runCommandWithTimeout(["git", "init", "-q", workspaceDir], { timeoutMs: 10_000 }))
        .code,
    ).toBe(0);
    await fs.mkdir(path.join(workspaceDir, "dist"));
    await fs.writeFile(path.join(workspaceDir, "dist", "output.js"), "generated");
    const initial = await runStandalone([baseCommit, "eligible"], homeDir);
    expect(initial.code, initial.stderr).toBe(0);
    expect(
      (await readWorkspaceManifest(homeDir, initial.stdout.trim())).manifest.entries.map(
        (entry) => entry.path,
      ),
    ).toEqual([".gitignore", "new.txt"]);
    const { rawManifest } = manifestFixture([fileEntry("keep.ignored", Buffer.from("retained"))], {
      baseCommit,
    });
    const digest = await writeManifest(homeDir, rawManifest);
    const eligible = await runStandalone([baseCommit, "eligible", digest], homeDir);
    expect(eligible.code, eligible.stderr).toBe(0);
    expect(
      (await readWorkspaceManifest(homeDir, eligible.stdout.trim())).manifest.entries.map(
        (entry) => entry.path,
      ),
    ).toEqual([".gitignore", "keep.ignored", "new.txt"]);
    const args = [baseCommit, "all", digest];
    const child = await runStandalone(args, homeDir);
    expect(child.code, child.stderr).toBe(0);
    rejectChild();
    const native = await capture(args);
    expect(native.stdout).toBe(child.stdout);
    const { manifest } = await readWorkspaceManifest(homeDir, native.stdout.trim());
    expect(manifest.entries.map((entry) => entry.path)).toEqual([
      ".artifacts/proof.txt",
      ".gitignore",
      "keep.ignored",
      "new.txt",
    ]);
  });

  it("captures a memo-bounded program from another gateway version without spawning", async () => {
    const { runtime, identity, workspaceDir } = await fixture();
    rejectChild();
    await fs.writeFile(path.join(workspaceDir, "file.txt"), "before");
    const bounded = createRemoteWorkspaceManifestScript(8192);
    expect(bounded).not.toBe(REMOTE_WORKSPACE_MANIFEST_JS);
    const capture = async (memo: string) => {
      const result = await runtime.exec({
        ...identity,
        argv: [...command.slice(0, 2), bounded, workspaceDir, "", "all", "memo-v1"],
        input: memo,
      });
      expect(result).toMatchObject({ code: 0, termination: "exit" });
      return parseRemoteWorkspaceManifestEnvelope(result.stdout);
    };
    const first = await capture("[]");
    expect(first.metrics).toMatchObject({ contentHashCount: 1, memoHitCount: 0 });
    const second = await capture(JSON.stringify(first.memo));
    expect(second.manifestRef).toBe(first.manifestRef);
    // The resident witness may serve this exact request from its stat witness
    // instead of the script's memo, depending on the clock and ctime window.
    expect(second.metrics.memoHitCount).toBeLessThanOrEqual(1);
  });

  it("applies the parsed memo cap to the resident capture result", async () => {
    const { runtime, identity, workspaceDir } = await fixture();
    rejectChild();
    await fs.writeFile(path.join(workspaceDir, "file.txt"), "before");
    const result = await runtime.exec({
      ...identity,
      argv: [
        ...command.slice(0, 2),
        createRemoteWorkspaceManifestScript(2),
        workspaceDir,
        "",
        "all",
        "memo-v1",
      ],
      input: "[]",
    });
    expect(result).toMatchObject({ code: 0, termination: "exit" });
    const envelope = parseRemoteWorkspaceManifestEnvelope(result.stdout);
    expect(envelope.memo).toEqual([]);
  });

  it("recognizes only the shipped capture program and its memo cap", () => {
    expect(parseRemoteWorkspaceManifestScript(REMOTE_WORKSPACE_MANIFEST_JS)).toBe(8_388_608);
    expect(parseRemoteWorkspaceManifestScript(createRemoteWorkspaceManifestScript(2))).toBe(2);
    expect(parseRemoteWorkspaceManifestScript(`${REMOTE_WORKSPACE_MANIFEST_JS}\n`)).toBeNull();
    expect(
      parseRemoteWorkspaceManifestScript(
        createRemoteWorkspaceManifestScript(8192).replace(
          "main().catch",
          "process.exit(0);main().catch",
        ),
      ),
    ).toBeNull();
    expect(
      parseRemoteWorkspaceManifestScript(
        createRemoteWorkspaceManifestScript(8192).replace(
          "const MAX_WORKSPACE_HASH_MEMO_BYTES = 8192;",
          "const MAX_WORKSPACE_HASH_MEMO_BYTES = 0;",
        ),
      ),
    ).toBeNull();
  });

  it("keeps changed programs on the child path and rejects other workspaces", async () => {
    const { runtime, identity, workspaceDir } = await fixture();
    const child = rejectChild();
    const argv = [...command, workspaceDir, "", "all", "memo-v1"];
    await expect(
      runtime.exec({ ...identity, argv: argv.with(2, `${REMOTE_WORKSPACE_MANIFEST_JS}\n`) }),
    ).rejects.toThrow("unexpected child");
    expect(child).toHaveBeenCalledOnce();
    await expect(
      runtime.exec({ ...identity, argv: argv.with(3, path.dirname(workspaceDir)) }),
    ).rejects.toThrow("outside its workspace");
    expect(child).toHaveBeenCalledOnce();
  });

  it("keeps the workspace environment and joins a cancelled Git read before releasing capture", async () => {
    const { workspaceDir, capture: captureWorkspace } = await fixture();
    const home = path.dirname(workspaceDir);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const controller = new AbortController();
    vi.spyOn(gitExec, "executeGitCommandBuffered").mockImplementation(
      async (cwd, _args, options) => {
        expect(cwd).toBe(workspaceDir);
        expect(options).toMatchObject({
          baseEnv: { HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
          signal: expect.any(AbortSignal),
          killProcessTree: true,
        });
        entered.resolve();
        await release.promise;
        return commandResult();
      },
    );
    let settled = false;
    const capture = captureWorkspace(["a".repeat(40), "eligible"], controller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        capture,
        "capture ended before Git admission",
      );
      controller.abort();
      await Promise.resolve();
      expect(settled).toBe(false);
      release.resolve();
      expect(await capture).toBeInstanceOf(Error);
      expect(await fs.readdir(path.join(home, ".openclaw-worker", "manifests"))).toEqual([]);
    } finally {
      controller.abort();
      release.resolve();
      await capture;
    }
  });
});
