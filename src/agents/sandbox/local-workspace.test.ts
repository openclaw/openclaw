import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { withLocalWorkspaceStore } from "../../gateway/worker-environments/local-workspace-store.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import * as backoff from "../../infra/backoff.js";
import { runCommandBuffered } from "../../process/exec.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import type { SandboxBackendHandle } from "./backend-handle.types.js";
import { createSandboxFsBridge } from "./fs-bridge.js";
import { createSandboxInputStager } from "./input-stager.js";
import { bindSandboxInputStager, getSandboxInputStager } from "./input-staging.js";
import { bindLocalSandboxWorkspace } from "./local-workspace.js";
import { getSandboxSurvivors, sandboxSurvivors } from "./process-survivors.js";
import { createSandboxTestContext } from "./test-fixtures.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const execParams = { command: "true", env: {}, usePty: false };
function createLocalSandbox(
  root: string,
  assertCurrent: () => void,
  overrides: Partial<SandboxBackendHandle> = {},
  afterShell: (params: Parameters<SandboxBackendHandle["runShellCommand"]>[0]) => void = () => {},
) {
  const backend: SandboxBackendHandle = {
    id: "local-test",
    runtimeId: "local-test",
    runtimeLabel: "local-test",
    workdir: root,
    buildExecSpec: async () => ({ argv: ["true"], env: {}, stdinMode: "pipe-closed" }),
    runShellCommand: async (params) => {
      const result = await runCommandBuffered(
        ["sh", "-c", params.script, "sandbox-test", ...(params.args ?? [])],
        { input: params.stdin, signal: params.signal, timeoutMs: 10000 },
      );
      afterShell(params);
      if (result.code !== 0 && !params.allowFailure) {
        throw new Error(result.stderr.toString());
      }
      return { code: result.code ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
    ...overrides,
  };
  const sandbox = {
    ...createSandboxTestContext({
      overrides: { workspaceDir: root, agentWorkspaceDir: root, containerWorkdir: root, backend },
    }),
    backend,
  };
  const bridge = createSandboxFsBridge({ sandbox, assertCurrent });
  sandbox.fsBridge = bridge;
  const bind = (projection: Partial<Parameters<typeof bindLocalSandboxWorkspace>[1]> = {}) =>
    bindLocalSandboxWorkspace(sandbox, {
      [Symbol.dispose]() {},
      workspaceDir: root,
      workspaceCwd: root,
      checkpoint: async () => {},
      reportSyncFailure: async () => {},
      retireUnusedRuntime: async () => {},
      terminate: async (run) => await run(),
      retain: () => {
        assertCurrent();
        return () => {};
      },
      provision: async (run) => await run(),
      assertCurrent,
      ...projection,
    });
  return { backend, bridge, bind, sandbox };
}

it("guards managed sandbox survivor checks with the projection lease", async () => {
  const probe = vi.fn(async () => true);
  const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
    prepareProcessCleanup: (env) => ({
      env,
      [sandboxSurvivors]: { probe, terminate: async () => true },
      terminate: async () => {},
      interrupt: async () => false,
    }),
  });
  let current = true;
  bind({
    provision: async (run) => {
      if (!current) {
        throw new Error("stale projection");
      }
      return await run();
    },
  });
  const cleanup = getSandboxSurvivors(backend.prepareProcessCleanup!({}))!;
  await expect(cleanup.probe()).resolves.toBe(true);
  current = false;
  await expect(cleanup.probe()).rejects.toThrow("stale projection");
  expect(probe).toHaveBeenCalledOnce();
});

it.each(["natural", "forced"])(
  "closes a worker session after a %s exit when its files cannot be saved",
  async (exit) => {
    const probe = vi.fn(async () => false).mockResolvedValueOnce(true);
    const terminate = vi.fn(async () => true);
    const conflict = new Error("checkpoint conflict");
    const checkpoint = vi.fn(async () => {
      throw conflict;
    });
    const reportSyncFailure = vi.fn(async () => {});
    const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
      prepareProcessCleanup: (env) => ({
        env,
        [sandboxSurvivors]: { probe, terminate },
        terminate: async () => {},
        interrupt: async () => false,
      }),
    });
    bind({
      reportSyncFailure,
      retainCleanup: () => () => {},
      probeCleanup: async (run) => await run(),
      terminate: async (run) => {
        await run();
        await checkpoint();
      },
    });
    const survivors = getSandboxSurvivors(backend.prepareProcessCleanup!({}))!;
    survivors.retain!();
    await expect(survivors.probe()).resolves.toBe(true);
    if (exit === "natural") {
      await expect(survivors.probe()).resolves.toBe(false);
    } else {
      terminate.mockRejectedValueOnce(new Error("container offline"));
      await expect(survivors.terminate()).rejects.toThrow("container offline");
      expect(reportSyncFailure).not.toHaveBeenCalled();
      await expect(survivors.terminate()).resolves.toBe(true);
    }
    await expect(survivors.probe()).resolves.toBe(false);
    await expect(survivors.terminate()).resolves.toBe(true);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(reportSyncFailure).toHaveBeenCalledExactlyOnceWith(conflict);
  },
);

it("reports a failed save from the launcher's own Stop", async () => {
  const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
    prepareProcessCleanup: (env) => ({
      env,
      [sandboxSurvivors]: { probe: async () => false, terminate: async () => true },
      terminate: async () => {},
      interrupt: async () => false,
    }),
  });
  bind({
    terminate: async (run) => {
      await run();
      throw new Error("checkpoint conflict");
    },
  });
  const survivors = getSandboxSurvivors(backend.prepareProcessCleanup!({}))!;
  await expect(survivors.terminate()).rejects.toThrow("checkpoint conflict");
});

const finalization = (status: "completed" | "failed", token: unknown) => ({
  status,
  exitCode: status === "completed" ? 0 : null,
  timedOut: false,
  token,
});

it.each(["probe", "failed probe", "Stop", "failed Stop"])(
  "settles a tracked worker after its workspace owner retires: %s",
  async (mode) => {
    const probe = vi.fn(async () => mode === "Stop" || mode === "failed Stop");
    const terminate = vi.fn(async () => true);
    if (mode === "failed probe") {
      probe.mockRejectedValueOnce(new Error("container offline"));
    } else if (mode === "failed Stop") {
      terminate.mockRejectedValueOnce(new Error("container offline"));
    }
    let current = true;
    const assertOwner = () => {
      if (!current) {
        throw new Error("Local sandbox workspace changed");
      }
    };
    const release = vi.fn();
    const checkpoint = vi.fn();
    const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
      prepareProcessCleanup: (env) => ({
        env,
        [sandboxSurvivors]: { probe, terminate },
        terminate: async () => {},
        interrupt: async () => false,
      }),
    });
    bind({
      assertOwnerCurrent: assertOwner,
      retainCleanup: () => {
        assertOwner();
        return release;
      },
      probeCleanup: async (run) => {
        assertOwner();
        return await run();
      },
      terminate: async (run) => {
        assertOwner();
        await run();
        checkpoint();
      },
    });
    const survivors = getSandboxSurvivors(backend.prepareProcessCleanup!({}))!;
    survivors.retain!();
    current = false;
    const stop = mode.endsWith("Stop");
    const settle = async () => (stop ? await survivors.terminate() : !(await survivors.probe()));
    if (mode.startsWith("failed")) {
      await expect(settle()).rejects.toThrow("container offline");
    }
    await expect(settle()).resolves.toBe(true);
    await expect(survivors.probe()).resolves.toBe(false);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledTimes(stop ? (mode === "Stop" ? 1 : 2) : 0);
  },
);

it("applies one scan deadline to the workspace wait and the container check", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  onTestFinished(() => timeout.mockRestore());
  const probe = vi.fn(async (_signal?: AbortSignal) => false);
  const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
    prepareProcessCleanup: (env) => ({
      env,
      [sandboxSurvivors]: { probe, terminate: async () => true },
      terminate: async () => {},
      interrupt: async () => false,
    }),
  });
  let workspaceWait = Promise.resolve();
  bind({
    probeCleanup: async (run, signal) => {
      await racePromiseWithAbortSignal(workspaceWait, signal, (aborted) => aborted.reason);
      return await run();
    },
  });
  const survivors = getSandboxSurvivors(backend.prepareProcessCleanup!({}))!;
  await expect(survivors.probe()).resolves.toBe(false);
  expect(probe).toHaveBeenLastCalledWith(deadline.signal);
  expect(timeout).toHaveBeenCalledOnce();
  workspaceWait = new Promise(() => {});
  const waiting = survivors.probe();
  deadline.abort(new Error("scan deadline"));
  await expect(waiting).rejects.toThrow("scan deadline");
  expect(probe).toHaveBeenCalledOnce();
});

it("keeps scanning after a best-effort Stop that confirmed nothing", async () => {
  const probe = vi.fn(async () => true);
  const terminate = vi.fn(async () => true).mockResolvedValueOnce(false);
  const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
    prepareProcessCleanup: (env) => ({
      env,
      [sandboxSurvivors]: { probe, terminate },
      terminate: async () => {},
      interrupt: async () => false,
    }),
  });
  bind({});
  const cleanup = backend.prepareProcessCleanup!({});
  await cleanup.terminate();
  const survivors = getSandboxSurvivors(cleanup)!;
  await expect(survivors.probe()).resolves.toBe(true);
  await expect(survivors.terminate()).resolves.toBe(false);
  await expect(survivors.probe()).resolves.toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("leaves an empty initial scan to the launcher’s single checkpoint", async () => {
  const checkpoint = vi.fn(async () => {});
  const { backend, bind } = createLocalSandbox("/workspace", () => {}, {
    prepareProcessCleanup: (env) => ({
      env,
      [sandboxSurvivors]: { probe: async () => false, terminate: async () => true },
      terminate: async () => {},
      interrupt: async () => false,
    }),
  });
  bind({
    checkpoint,
    terminate: async (run) => {
      await run();
      await checkpoint();
    },
  });
  const cleanup = backend.prepareProcessCleanup!({});
  const spec = await backend.buildExecSpec(execParams);
  await expect(getSandboxSurvivors(cleanup)!.probe()).resolves.toBe(false);
  expect(checkpoint).not.toHaveBeenCalled();
  await backend.finalizeExec!(finalization("completed", spec.finalizeToken));
  expect(checkpoint).toHaveBeenCalledOnce();
});

it("hands a workspace lease to a waiting sandbox call before later checkpoints", async () => {
  await withOpenClawTestState({ label: "sandbox-lease-handoff" }, async ({ env, workspaceDir }) => {
    const params = { worktreeId: "own-worktree", env };
    const enteredGate = createEnteredGate();
    const retry = createDeferred();
    const order: string[] = [];
    const holder = withLocalWorkspaceStore(params, enteredGate.wait);
    await enteredGate.entered;
    const sleep = vi.spyOn(backoff, "sleepWithAbort").mockImplementation(() => retry.promise);
    const { backend, bind } = createLocalSandbox(workspaceDir, () => {}, {
      runShellCommand: async () => {
        order.push("tool");
        return { code: 0, stdout: Buffer.from("finished"), stderr: Buffer.alloc(0) };
      },
    });
    bind({ provision: (run, signal) => withLocalWorkspaceStore({ ...params, signal }, run) });
    const tool = backend.runShellCommand({ script: "true" });
    try {
      await withLocalWorkspaceStore({ ...params, worktreeId: "other-worktree" }, async () => {});
      enteredGate.release();
      await holder;
      for (let cycle = 0; cycle < 3; cycle++) {
        await withLocalWorkspaceStore(params, async () => {
          order.push("checkpoint");
        });
      }
      retry.resolve();
      expect((await tool).stdout.toString()).toBe("finished");
      expect(order).toEqual(["tool", "checkpoint", "checkpoint", "checkpoint"]);
    } finally {
      enteredGate.release();
      retry.resolve();
      sleep.mockRestore();
      await Promise.allSettled([holder, tool]);
    }
  });
});

it("reports a tool-triggered checkpoint waiting on its own lease immediately", async () => {
  await withOpenClawTestState(
    { label: "sandbox-lease-self-wait" },
    async ({ env, workspaceDir }) => {
      const controller = new AbortController();
      const triggered = createDeferred();
      const params = { worktreeId: "own-worktree", env, signal: controller.signal };
      const { backend, bind } = createLocalSandbox(workspaceDir, () => {}, {
        runShellCommand: async () => {
          const checkpoint = withLocalWorkspaceStore(params, async () => {});
          triggered.resolve();
          await checkpoint;
          return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      });
      bind({ provision: (run) => withLocalWorkspaceStore(params, run) });
      const result = backend.runShellCommand({ script: "true" }).catch((error: unknown) => error);
      await triggered.promise;
      await withLocalWorkspaceStore({ ...params, worktreeId: "other-worktree" }, async () => {});
      controller.abort(new Error("test stopped self-wait"));
      expect(await result).toMatchObject({ message: expect.stringContaining("already holds") });
    },
  );
});

it.each(["timeout", "abort"])(
  "bounds a sandbox lease waiter and removes its queue slot: %s",
  async (ending) => {
    await withOpenClawTestState(
      { label: "sandbox-lease-deadline" },
      async ({ env, workspaceDir }) => {
        const params = { worktreeId: "own-worktree", env };
        const enteredGate = createEnteredGate();
        const holder = withLocalWorkspaceStore(params, enteredGate.wait);
        await enteredGate.entered;
        const command = vi.fn(async () => ({
          code: 0,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
        }));
        const { backend, bind } = createLocalSandbox(workspaceDir, () => {}, {
          runShellCommand: command,
        });
        bind({ provision: (run, signal) => withLocalWorkspaceStore({ ...params, signal }, run) });
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const controller = new AbortController();
        const pending = backend
          .runShellCommand({ script: "true", signal: controller.signal })
          .catch((error: unknown) => error);
        try {
          if (ending === "timeout") {
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await pending).toMatchObject({
              code: "OPENCLAW_STATE_LEASE_HELD",
              message: expect.stringMatching(/Timed out after 60000 ms.*retry the tool call/),
            });
          } else {
            controller.abort(new Error("caller stopped waiting"));
            expect(await pending).toMatchObject({
              code: "OPENCLAW_STATE_LEASE_ABORTED",
              cause: controller.signal.reason,
            });
          }
          expect(command).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
          enteredGate.release();
          await holder;
        }
        await backend.runShellCommand({ script: "true" });
        expect(command).toHaveBeenCalledOnce();
      },
    );
  },
);

it.runIf(process.platform !== "win32")(
  "keeps real bridge reads, path identity, and writes while checkpointing mutations",
  async () => {
    const root = dirs.make("openclaw-bound-local-bridge-");
    let authority = new AbortController();
    let revokeDuringBuild = false;
    let waitForAdmission: Promise<void> | undefined;
    const checkpoint = vi.fn(async () => {});
    const finalized = vi.fn(async () => {});
    const assertCurrent = () => authority.signal.throwIfAborted();
    const { backend, bridge, bind } = createLocalSandbox(root, assertCurrent, {
      buildExecSpec: async () => {
        if (revokeDuringBuild) {
          authority.abort(new Error("revoked"));
        }
        return { argv: ["true"], env: {}, stdinMode: "pipe-closed", finalizeToken: "prepared" };
      },
      finalizeExec: finalized,
    });
    bindSandboxInputStager(bridge, createSandboxInputStager({ root, bridge, assertCurrent }));
    bind({
      checkpoint,
      provision: async (run) => {
        await waitForAdmission;
        return await run();
      },
    });
    await bridge.writeFile({ filePath: "note.txt", data: "bound write" });
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(bridge.resolvePath({ filePath: "note.txt" }).hostPath).toBe(path.join(root, "note.txt"));
    expect((await bridge.readFile({ filePath: "note.txt" })).toString()).toBe("bound write");
    expect(bridge.pathMappings?.length).toBeGreaterThan(0);
    const spec = await backend.buildExecSpec(execParams);
    authority.abort(new Error("revoked"));
    expect(() => spec.assertCurrent?.()).toThrow("revoked");
    await expect(bridge.writeFile({ filePath: "blocked.txt", data: "no" })).rejects.toThrow(
      "revoked",
    );
    await expect(bridge.readFile({ filePath: "note.txt" })).rejects.toThrow("revoked");
    await expect(bridge.stat({ filePath: "note.txt" })).rejects.toThrow("revoked");
    await expect(fs.stat(path.join(root, "blocked.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    authority = new AbortController();
    await backend.finalizeExec?.(finalization("completed", spec.finalizeToken));
    expect(finalized).toHaveBeenCalledOnce();
    expect(finalized).toHaveBeenCalledWith(finalization("completed", "prepared"));
    expect(checkpoint).toHaveBeenCalledTimes(2);
    revokeDuringBuild = true;
    await expect(backend.buildExecSpec(execParams)).rejects.toThrow("revoked");
    expect(finalized).toHaveBeenLastCalledWith(finalization("failed", "prepared"));
    expect(checkpoint).toHaveBeenCalledTimes(2);
    revokeDuringBuild = false;
    authority = new AbortController();
    const rejectAfterAdmission = async (start: () => Promise<unknown>[]) => {
      const admission = createDeferred();
      waitForAdmission = admission.promise;
      const pending = start();
      authority.abort(new Error("revoked"));
      admission.resolve();
      for (const operation of pending) {
        await expect(operation).rejects.toThrow("revoked");
      }
    };
    await rejectAfterAdmission(() => [
      backend.runShellCommand({ script: `touch "${root}/blocked.txt"` }),
      backend.buildExecSpec(execParams),
    ]);
    await expect(fs.stat(path.join(root, "blocked.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    authority = new AbortController();
    waitForAdmission = undefined;
    const stage = getSandboxInputStager(bridge)!;
    const stageInput = (prefix: string, content: string) =>
      stage({ prefix, content, assertCurrent: () => {} });
    const checkpointsBeforeInput = checkpoint.mock.calls.length;
    const staged = await stageInput("fetched-input", "trusted input");
    expect(await fs.readFile(staged, "utf8")).toBe("trusted input");
    expect(checkpoint).toHaveBeenCalledTimes(checkpointsBeforeInput + 1);
    const before = await fs.readdir(path.dirname(path.dirname(staged)));
    await rejectAfterAdmission(() => [stageInput("late-input", "blocked")]);
    expect(await fs.readdir(path.dirname(path.dirname(staged)))).toEqual(before);
  },
);

it.runIf(process.platform !== "win32")(
  "rejects a filesystem mutation when authority closes during path preparation",
  async () => {
    const root = dirs.make("openclaw-bound-revocation-");
    const authority = new AbortController();
    const assertCurrent = () => authority.signal.throwIfAborted();
    const { bridge, bind } = createLocalSandbox(root, assertCurrent, {}, (params) => {
      if (params.stdin === undefined) {
        authority.abort(new Error("revoked during preparation"));
      }
    });
    bind();
    await fs.mkdir(path.join(root, "real"));
    await fs.symlink("real", path.join(root, "linked"));
    await expect(
      bridge.writeFile({ filePath: "linked/late.txt", data: "must not write" }),
    ).rejects.toThrow("revoked during preparation");
    await expect(fs.stat(path.join(root, "real", "late.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

describe("deferred workspace sync", () => {
  const setup = (
    checkpoint: () => Promise<void>,
    reportSyncFailure = vi.fn(async (_error: unknown) => {}),
    unsaved = false,
  ) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const root = dirs.make("sandbox-deferred-sync-");
    const released = vi.fn();
    const local = createLocalSandbox(root, () => {}, {
      finalizeExec: async () => {},
      buildExecSpec: async () => ({ argv: ["true"], env: {}, stdinMode: "pipe-closed" }),
    });
    local.bind({
      checkpoint,
      reportSyncFailure,
      retain: () => released,
      leftUnsaved: async () => unsaved,
    });
    const sync = local.sandbox.workspaceSync!;
    sync.defer();
    const exec = async () => {
      const spec = await local.backend.buildExecSpec(execParams);
      await local.backend.finalizeExec!(finalization("completed", spec.finalizeToken));
    };
    return { backend: local.backend, sync, exec, released, reportSyncFailure };
  };
  afterEach(() => vi.useRealTimers());

  it("answers before the copy and copies once after a quiet period", async () => {
    const copy = createDeferred();
    const checkpoint = vi.fn(() => copy.promise);
    const { exec, released, sync } = setup(checkpoint);
    await exec();
    await vi.advanceTimersByTimeAsync(400);
    await exec();
    await vi.advanceTimersByTimeAsync(400);
    expect(checkpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(released).not.toHaveBeenCalled();
    copy.resolve();
    await sync.settle();
    expect(released).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it("copies at once for a waiting reader, including changes made during a copy", async () => {
    const copies = [createDeferred(), createDeferred()];
    const checkpoint = vi.fn(() => copies[checkpoint.mock.calls.length - 1]!.promise);
    const { exec, sync } = setup(checkpoint);
    await exec();
    let settled = false;
    const waiting = sync.settle().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(checkpoint).toHaveBeenCalledOnce();
    await exec();
    copies[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    copies[1]!.resolve();
    await waiting;
  });

  it("reports a failed copy to one command and blocks readers until a copy succeeds", async () => {
    const checkpoint = vi.fn(async () => {});
    checkpoint.mockRejectedValue(new Error("copy refused"));
    const { exec, reportSyncFailure, sync } = setup(checkpoint);
    await exec();
    await vi.advanceTimersByTimeAsync(500);
    await expect(exec()).rejects.toThrow("copy refused");
    await expect(sync.settle()).rejects.toThrow("copy refused");
    await expect(sync.settle()).rejects.toThrow("copy refused");
    expect(checkpoint).toHaveBeenCalledTimes(3);
    await exec();
    checkpoint.mockResolvedValue(undefined);
    await sync.settle();
    await sync.settle();
    await sync.finish();
    expect(checkpoint).toHaveBeenCalledTimes(4);
    expect(reportSyncFailure).not.toHaveBeenCalled();
  });

  it("copies changes left by an earlier turn before the first reader", async () => {
    const checkpoint = vi.fn(async () => {});
    checkpoint.mockRejectedValueOnce(new Error("copy refused"));
    const { sync } = setup(checkpoint, undefined, true);
    await expect(sync.settle()).rejects.toThrow("copy refused");
    await sync.settle();
    await sync.settle();
    expect(checkpoint).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["settle", false],
    ["settle", true],
    ["finish", false],
    ["finish", true],
  ] as const)("saves a running command's changes on %s (queued=%s)", async (boundary, queued) => {
    let contents = "initial";
    let saved = contents;
    const checkpoint = vi.fn(async () => {
      saved = contents;
    });
    const { backend, sync, exec, released } = setup(checkpoint);
    if (queued) {
      await exec();
    }
    const spec = await backend.buildExecSpec(execParams);
    contents = "updated while running";
    expect(checkpoint).not.toHaveBeenCalled();
    await sync[boundary]();
    expect(saved).toBe("updated while running");
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(released).toHaveBeenCalledTimes(queued ? 1 : 0);
    contents = "updated after barrier";
    await sync[boundary]();
    const copies = boundary === "finish" ? 1 : 2;
    expect(checkpoint).toHaveBeenCalledTimes(copies);
    expect(saved).toBe(boundary === "finish" ? "updated while running" : "updated after barrier");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(checkpoint).toHaveBeenCalledTimes(copies);
    contents = "updated before exit";
    await backend.finalizeExec!(finalization("completed", spec.finalizeToken));
    if (boundary === "settle") {
      await sync.finish();
    }
    expect(saved).toBe("updated before exit");
    expect(released).toHaveBeenCalledTimes(queued ? 2 : 1);
  });

  it("waits for an earlier copy before saving active writes", async () => {
    const copying = createDeferred();
    let contents = "initial";
    let saved = contents;
    const checkpoint = vi.fn(async () => {
      const snapshot = contents;
      if (checkpoint.mock.calls.length === 1) {
        await copying.promise;
      }
      saved = snapshot;
    });
    const { backend, exec, sync } = setup(checkpoint);
    await exec();
    const spec = await backend.buildExecSpec(execParams);
    await vi.advanceTimersByTimeAsync(5_000);
    contents = "updated while copying";
    const waiting = sync.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(checkpoint).toHaveBeenCalledOnce();
    copying.resolve();
    await waiting;
    expect(saved).toBe("updated while copying");
    expect(checkpoint).toHaveBeenCalledTimes(2);
    await backend.finalizeExec!(finalization("completed", spec.finalizeToken));
  });

  it("does not copy during a short command", async () => {
    const checkpoint = vi.fn(async () => {});
    const { backend, exec, sync } = setup(checkpoint);
    await exec();
    const spec = await backend.buildExecSpec(execParams);
    await vi.advanceTimersByTimeAsync(4_900);
    expect(checkpoint).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(checkpoint).toHaveBeenCalledOnce();
    await backend.finalizeExec!(finalization("completed", spec.finalizeToken));
    await sync.finish();
    expect(checkpoint).toHaveBeenCalledTimes(2);
  });

  it("retries a failed last copy, reports it in the chat and keeps readers blocked", async () => {
    const failure = new Error("copy refused");
    const checkpoint = vi.fn(async () => {});
    checkpoint.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    checkpoint.mockRejectedValueOnce(failure);
    const { exec, reportSyncFailure, released, sync } = setup(checkpoint);
    await exec();
    await sync.finish();
    expect(reportSyncFailure).toHaveBeenCalledExactlyOnceWith(failure);
    expect(released).toHaveBeenCalledOnce();
    await expect(sync.settle()).rejects.toThrow("copy refused");
    await exec();
    expect(checkpoint).toHaveBeenCalledTimes(4);
    checkpoint.mockClear();
    await sync.finish();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(reportSyncFailure).toHaveBeenCalledOnce();
    expect(released).toHaveBeenCalledTimes(2);
  });
});
