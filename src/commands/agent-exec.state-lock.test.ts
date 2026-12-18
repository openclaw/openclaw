import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  captureAgentHarnessCompletionCustody,
  type AgentHarnessCompletionCustody,
} from "../agents/agent-harness-completion-custody.js";
import { createAgentHarnessCompletionScope } from "../agents/agent-harness-completion-scope.js";
import {
  captureAgentCleanupScope,
  recordAgentCleanupFailure,
  createAgentCleanupScope,
  runAgentCleanupStep,
  runOwnedAgentCleanup,
} from "../agents/run-cleanup-timeout.js";
import { resetConfigRuntimeState } from "../config/runtime-snapshot.js";
import {
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { createContext } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import * as processSignalBridge from "../infra/process-signal-bridge.js";
import { captureNativeSignalBridge } from "../infra/process-signal-bridge.test-support.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { createSqliteAuditRecordWriter } from "../infra/sqlite-audit-record-store.async.js";
import { createSqliteAuditRecordStore } from "../infra/sqlite-audit-record-store.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import * as admission from "../process/gateway-work-admission.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  withOpenClawAgentDatabaseAsync,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { createCanonicalAgentConfigFixture } from "../test-utils/config-roster.js";
import { runAgentExecWithMock as runExec } from "./agent-exec.test-helpers.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const createSignalBridge = processSignalBridge.createProcessSignalBridge;
const signalCaptures: ReturnType<typeof captureNativeSignalBridge>[] = [];
afterEach(() => {
  try {
    for (const signals of signalCaptures) {
      signals.dispose();
    }
    signalCaptures.length = 0;
  } finally {
    vi.restoreAllMocks();
  }
});
const success = () => ({ payloads: [{ text: "done", mediaUrl: null }], meta: { durationMs: 1 } });
function stateFixture() {
  return { stateDir: tempDirs.make("openclaw-agent-exec-lock-") };
}
async function expectOwner(stateDir: string, held: boolean) {
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  };
  const owner = await readActiveGatewayLockIdentity({ env, includeEmbedded: true });
  expect(owner?.pid).toBe(held ? process.pid : undefined);
}

it.each([false, true])(
  "keeps local CLI custody only when automatic cleanup is uncertain (uncertain: %s)",
  async (uncertain) => {
    const { stateDir } = stateFixture();
    const configPath = path.join(stateDir, "openclaw.json");
    const { config } = createCanonicalAgentConfigFixture({
      agents: { defaults: { workspace: path.join(stateDir, "workspace") } },
    });
    await fs.writeFile(configPath, JSON.stringify(config));
    const { agentCommand } = await import("./agent.js");
    const { agentCliCommand } = await import("./agent-via-gateway.js");
    const command = vi.mocked(agentCommand);
    const log = { warn: vi.fn() };
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
    resetConfigRuntimeState();
    try {
      command.mockReset().mockImplementationOnce(async () => {
        await expectOwner(stateDir, true);
        await runAgentCleanupStep({
          runId: "local-cleanup-proof",
          sessionId: "local-cleanup-proof",
          step: "owned-resource",
          log,
          cleanup: async () => {
            if (uncertain) {
              throw new Error("synthetic cleanup failure");
            }
          },
        });
        return success();
      });
      await expect(
        agentCliCommand(
          { local: true, sessionKey: "agent:main:cleanup-proof", message: "inspect" },
          createTestRuntime(),
        ),
      ).resolves.toEqual(success());
      expect(log.warn).toHaveBeenCalledTimes(uncertain ? 1 : 0);
      await expectOwner(stateDir, uncertain);
    } finally {
      command.mockReset();
      resetConfigRuntimeState();
      vi.unstubAllEnvs();
    }
  },
);

describe("agent exec retained-state ownership", () => {
  const cleanupError = new CommandProcessCleanupError();
  const unrelatedError = Object.assign(new Error("run failed"), { code: cleanupError.code });

  it.each([
    { retained: false, late: false },
    { retained: true, late: false },
    { retained: false, late: true },
    { retained: true, late: true },
    { retained: false, late: false, thrown: cleanupError },
    { retained: true, late: false, thrown: cleanupError },
    { retained: false, late: false, thrown: new AggregateError([cleanupError], "run failed") },
    { retained: true, late: false, thrown: new AggregateError([cleanupError], "run failed") },
    { retained: false, late: false, thrown: unrelatedError },
    { retained: true, late: false, thrown: unrelatedError },
    { retained: false, late: false, thrown: cleanupError, interrupt: true },
    { retained: false, late: false, thrown: cleanupError, rejected: "oneShot" },
    { retained: false, late: false, thrown: cleanupError, rejected: "normal" },
    { retained: false, late: false, thrown: cleanupError, rejected: "nested" },
    { retained: true, late: false, thrown: cleanupError, rejected: "oneShot" },
    { retained: false, late: false, thrown: cleanupError, rejected: "timeout" },
    { retained: false, late: false, thrown: cleanupError, rejected: "mixed" },
  ])(
    "preserves state only for uncertain cleanup (retained: $retained, late: $late, thrown: $thrown, interrupt: $interrupt, rejected=$rejected)",
    async ({ retained, late, thrown, interrupt, rejected }) => {
      const signals = interrupt ? captureNativeSignalBridge(createSignalBridge) : undefined;
      if (signals) {
        signalCaptures.push(signals);
        vi.spyOn(processSignalBridge, "createProcessSignalBridge").mockImplementationOnce(
          signals.create,
        );
      }
      const uncertain = thrown !== unrelatedError;
      const runtime = createTestRuntime();
      const fixture = retained ? stateFixture() : undefined;
      const previousStateDir = process.env.OPENCLAW_STATE_DIR;
      const cleanupScope = createAgentCleanupScope();
      let custody: AgentHarnessCompletionCustody | undefined;
      let resume: ReturnType<NonNullable<AgentHarnessCompletionCustody["pauseExecution"]>>;
      let reportFailure: (() => void) | undefined;
      let stateDir = "";
      const waiting = createDeferred<AbortSignal | undefined>();
      const held = createDeferred();
      const waitForIdle = admission.waitForGatewayRootWorkIdle;
      vi.spyOn(admission, "waitForGatewayRootWorkIdle").mockImplementationOnce((params) => {
        const drain = waitForIdle(params);
        waiting.resolve(params.signal);
        return drain;
      });
      const sibling = admission.tryBeginGatewayRootWorkAdmission("test:exec-sibling");
      assert.ok(sibling);
      try {
        const command = cleanupScope.run(() =>
          runExec("inspect", fixture ? { stateDir: fixture.stateDir } : {}, runtime, async () => {
            stateDir = process.env.OPENCLAW_STATE_DIR!;
            await fs.writeFile(path.join(stateDir, "owned-work"), "still owned");
            const context = createContext();
            const scope = createAgentHarnessCompletionScope({
              requesterSessionKey: "agent:main:main",
              gatewayContextResolver: () => context,
            });
            const root = admission.tryBeginGatewayRootWorkAdmission("test:exec-retry");
            assert.ok(root);
            try {
              custody = await root.run(() => captureAgentHarnessCompletionCustody(scope));
              assert.ok(custody);
              resume = custody.pauseExecution?.();
              assert.ok(resume);
            } finally {
              root.release();
            }
            if (rejected && thrown) {
              const info = {
                runId: "test",
                sessionId: "test",
                step: "cleanup",
                log: { warn: vi.fn() },
              };
              const reject = () =>
                runOwnedAgentCleanup({
                  ...info,
                  oneShotCliRun: rejected !== "normal",
                  cleanup: async () => {
                    throw thrown;
                  },
                });
              if (rejected === "timeout") {
                await runAgentCleanupStep({ ...info, timeoutMs: 1, cleanup: () => held.promise });
              }
              if (rejected === "mixed") {
                recordAgentCleanupFailure();
              }
              if (rejected === "nested") {
                await createAgentCleanupScope().run(reject);
              } else {
                await reject();
              }
            }
            if (thrown) {
              throw thrown;
            }
            const captured = captureAgentCleanupScope();
            reportFailure = () => captured(recordAgentCleanupFailure);
            if (!late) {
              reportFailure();
            }
            return success();
          }),
        );
        const first = await Promise.race([
          waiting.promise.then(() => "waiting"),
          command.then(() => "returned"),
        ]);
        const reportedEarly = !retained && !late && (!thrown || rejected === "mixed");
        expect.soft(first).toBe(reportedEarly ? "returned" : "waiting");
        expect(process.env.OPENCLAW_STATE_DIR).toBe(reportedEarly ? previousStateDir : stateDir);
        if (late) {
          assert.ok(reportFailure);
          reportFailure();
          expect((await waiting.promise)?.aborted).toBe(false);
        }
        expect.soft(custody?.isCurrent()).toBe(true);
        expect.soft(resume?.()).toBe(!uncertain);
        expect.soft(admission.getActiveGatewayRootWorkCount()).toBe(uncertain ? 1 : 2);
        custody?.release();
        if (signals) {
          signals.emit("SIGINT");
          await command;
          expect(runtime.exit).toHaveBeenCalledWith(130, { resetStream: process.stderr });
          expect(admission.getActiveGatewayRootWorkCount()).toBe(1);
        }
        sibling.release();
        const result = await command;
        expect.soft(admission.getActiveGatewayRootWorkCount()).toBe(0);
        expect(result.exitCode).toBe(1);
        expect(result.envelope).toMatchObject({ ok: false, status: "error" });
        if (!thrown) {
          expect(result.envelope).toMatchObject({
            final: "done",
            payloads: [{ text: "done" }],
            error: { kind: "cleanup" },
          });
        } else {
          expect(result.envelope.error).toMatchObject({
            kind: "exception",
            message: expect.stringContaining(thrown.message),
          });
          if (!signals) {
            expect(runtime.error).toHaveBeenLastCalledWith(result.envelope.error?.message);
          }
          expect(runtime.error).toHaveBeenCalledTimes(signals || !uncertain ? 1 : 2);
        }
        expect(cleanupScope.outcome).toBe(uncertain ? "uncertain" : "closed");
        expect(process.env.OPENCLAW_STATE_DIR).toBe(previousStateDir);
        if (fixture) {
          await expectOwner(fixture.stateDir, uncertain);
        }
        if (!uncertain && !fixture) {
          await expect(fs.stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          await expect(fs.readFile(path.join(stateDir, "owned-work"), "utf8")).resolves.toBe(
            "still owned",
          );
        }
      } finally {
        held.resolve();
        sibling.release();
        custody?.release();
        if (stateDir) {
          await fs.rm(stateDir, { recursive: true, force: true });
        }
      }
    },
  );

  it.each(["independent", "shared", "continuation", "none", "early"])(
    "keeps healthy work running through a detached cleanup timeout (%s)",
    async (kind) => {
      const held = createDeferred();
      const waiting = createDeferred();
      const finish = createDeferred();
      const idle = admission.waitForGatewayRootWorkIdle;
      const ended = vi.fn();
      vi.spyOn(admission, "waitForGatewayRootWorkIdle").mockImplementationOnce((params) => {
        const drain = idle({
          ...params,
          onWaitEnd() {
            ended();
            params.onWaitEnd?.();
          },
        });
        waiting.resolve();
        return drain;
      });
      let detached: Promise<void> | undefined;
      let healthy: Promise<void> | undefined;
      let stateDir = "";
      const command = runExec("inspect", {}, createTestRuntime(), async () => {
        stateDir = process.env.OPENCLAW_STATE_DIR!;
        const save = async () => {
          await finish.promise;
          expect(process.env.OPENCLAW_STATE_DIR).toBe(stateDir);
          await fs.writeFile(path.join(stateDir, "reply"), "delivered");
        };
        if (kind === "independent" || kind === "early") {
          healthy = admission.runWithGatewayDetachedWorkAdmission(save, "test:healthy");
        }
        const root = admission.tryBeginGatewayIndependentRootWorkAdmission("test:held-cleanup", {
          detachedWork: true,
        });
        assert.ok(root);
        const info = {
          runId: "sibling",
          sessionId: "test",
          step: "cleanup",
          log: { warn: vi.fn() },
        };
        detached = root
          .run(async () => {
            if (kind === "shared") {
              healthy = trackAsyncWork(save);
            } else if (kind === "continuation") {
              healthy = admission.runWithRetainedGatewayRootWork(save);
            }
            if (kind !== "early") {
              await waiting.promise;
            }
            await runAgentCleanupStep({ ...info, timeoutMs: 1, cleanup: () => held.promise });
          })
          .finally(root.release);
        if (kind === "early") {
          await detached;
        }
        throw cleanupError;
      });
      try {
        await Promise.race([waiting.promise, command]);
        assert.ok(detached && stateDir);
        await detached;
        if (kind !== "none") {
          assert.ok(healthy);
          await nextTurn();
          expect(ended).not.toHaveBeenCalled();
          expect(process.env.OPENCLAW_STATE_DIR).toBe(stateDir);
          finish.resolve();
          await healthy;
          expect(await fs.readFile(path.join(stateDir, "reply"), "utf8")).toBe("delivered");
        }
        expect((await command).exitCode).toBe(1);
        expect(ended).toHaveBeenCalledTimes(1);
        expect(admission.getActiveGatewayRootWorkCount()).toBe(1);
        expect((await fs.stat(stateDir)).isDirectory()).toBe(true);
      } finally {
        held.resolve();
        finish.resolve();
        await Promise.allSettled([detached, healthy, command]);
        await idle({});
        if (stateDir) {
          await fs.rm(stateDir, { recursive: true, force: true });
        }
      }
    },
  );

  it("exits on Ctrl-C when cleanup times out during the final MCP wait", async () => {
    const { createSessionMcpRuntimeManager, makeManagerRuntime, unopenedMcpConfig } =
      await import("../agents/agent-bundle-mcp-manager.test-support.js");
    const cleanup = await import("../agents/agent-bundle-mcp-manager-cleanup.js");
    const { createTestGatewayScheduler } = await import("../test-utils/gateway-scheduler-clock.js");
    const scheduler = createTestGatewayScheduler();
    const started = createDeferred();
    const held = createDeferred();
    const joined = createDeferred();
    const manager = createSessionMcpRuntimeManager({
      scheduler,
      createRuntime: async (input) =>
        makeManagerRuntime(input, undefined, {
          joinCleanup: async () => {
            started.resolve();
            await held.promise;
          },
        }),
    });
    vi.spyOn(cleanup, "peekSessionMcpRuntimeManager").mockReturnValue(manager);
    const close = manager.disposeAll;
    vi.spyOn(manager, "disposeAll").mockImplementationOnce(() => {
      const join = close();
      joined.resolve();
      return join;
    });
    const signals = captureNativeSignalBridge(createSignalBridge);
    signalCaptures.push(signals);
    vi.spyOn(processSignalBridge, "createProcessSignalBridge").mockImplementationOnce(
      signals.create,
    );
    const runtime = createTestRuntime();
    let stateDir = "";
    let retirement: Promise<void> | undefined;
    const command = runExec("inspect", {}, runtime, async () => {
      stateDir = process.env.OPENCLAW_STATE_DIR!;
      await manager.getOrCreate({
        sessionId: "held",
        workspaceDir: stateDir,
        cfg: unopenedMcpConfig,
        manifestRegistry: { plugins: [] },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      retirement = admission.runWithGatewayDetachedWorkAdmission(
        () =>
          runAgentCleanupStep({
            runId: "sibling",
            sessionId: "held",
            step: "cleanup",
            log: { warn: vi.fn() },
            timeoutMs: 10,
            cleanup: () => manager.disposeSession("held"),
          }),
        "test:mcp-retire",
      );
      await started.promise;
      throw cleanupError;
    });
    const waiting = createDeferred();
    const idle = admission.waitForGatewayRootWorkIdle;
    vi.spyOn(admission, "waitForGatewayRootWorkIdle").mockImplementationOnce((params) => {
      const drain = idle(params);
      waiting.resolve();
      return drain;
    });
    try {
      await Promise.race([waiting.promise, command]);
      assert.ok(retirement);
      signals.emit("SIGINT");
      await Promise.race([joined.promise, command]);
      expect(manager.disposeAll).toHaveBeenCalledTimes(1);
      expect(runtime.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      await retirement;
      await nextTurn();
      expect(runtime.exit).toHaveBeenCalledWith(130, { resetStream: process.stderr });
      await command;
      expect((await fs.stat(stateDir)).isDirectory()).toBe(true);
      expect(admission.getActiveGatewayRootWorkCount()).toBe(1);
    } finally {
      vi.useRealTimers();
      held.resolve();
      await Promise.allSettled([retirement, command]);
      await idle({});
      await close();
      await scheduler.stop();
      if (stateDir) {
        await fs.rm(stateDir, { recursive: true, force: true });
      }
    }
  });

  it("holds and releases state ownership around the run", async () => {
    const { stateDir } = stateFixture();
    await fs.writeFile(path.join(stateDir, "keep.txt"), "keep");
    const result = await runExec("inspect", { stateDir }, createTestRuntime(), async () => {
      await expectOwner(stateDir, true);
      return success();
    });
    expect(result.exitCode).toBe(0);
    await expectOwner(stateDir, false);
    await expect(fs.readFile(path.join(stateDir, "keep.txt"), "utf8")).resolves.toBe("keep");
  });

  it.each([
    { retained: false, signal: "SIGINT", exitCode: 130 },
    { retained: false, signal: "SIGTERM", exitCode: 143 },
    { retained: true, signal: "SIGINT", exitCode: 130 },
    { retained: true, signal: "SIGTERM", exitCode: 143 },
  ] as const)("settles state after $signal (retained: $retained)", async (testCase) => {
    const fixture = testCase.retained ? stateFixture() : undefined;
    const signals = captureNativeSignalBridge(createSignalBridge);
    signalCaptures.push(signals);
    const entered = createDeferred();
    const runtime = createTestRuntime();
    let stateDir = "";
    vi.spyOn(processSignalBridge, "createProcessSignalBridge").mockImplementationOnce(
      signals.create,
    );
    const run = runExec(
      "inspect",
      fixture ? { stateDir: fixture.stateDir } : {},
      runtime,
      async (opts) => {
        stateDir = process.env.OPENCLAW_STATE_DIR!;
        await fs.writeFile(path.join(stateDir, "keep.txt"), "keep");
        const signal = opts.abortSignal as AbortSignal;
        const pending = new Promise<never>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("agent exec aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
        entered.resolve();
        return pending;
      },
    );
    await Promise.race([
      entered.promise,
      run.then(() => {
        throw new Error("Run ended before signal admission");
      }),
    ]);
    signals.emit(testCase.signal);
    await run;
    if (fixture) {
      await expectOwner(fixture.stateDir, false);
      await expect(fs.readFile(path.join(stateDir, "keep.txt"), "utf8")).resolves.toBe("keep");
    } else {
      await expect(fs.stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
    expect(runtime.exit).toHaveBeenCalledWith(testCase.exitCode, { resetStream: process.stderr });
  });
});

it("closes temporary databases before removal and preserves independent handles", async () => {
  const independentRoot = tempDirs.make("openclaw-agent-exec-independent-");
  const independent = openOpenClawStateDatabase({
    env: { OPENCLAW_STATE_DIR: independentRoot },
  });
  const previousStateDir = process.env.OPENCLAW_STATE_DIR;
  const runtime = createTestRuntime();
  let runStateDir: string | undefined;
  let agentPath: string | undefined;
  let statePath: string | undefined;
  const handles: EngineConnection[] = [];
  const remove = fs.rm.bind(fs);
  const removed = vi.spyOn(fs, "rm").mockImplementation(async (pathname, options) => {
    if (pathname === runStateDir) {
      expect(handles).toHaveLength(2);
      expect(handles.every((handle) => !handle.isOpen)).toBe(true);
      expect(independent.db.isOpen).toBe(true);
    }
    await remove(pathname, options);
  });
  try {
    const result = await runExec("inspect", { authEnvOnly: true }, runtime, async () => {
      runStateDir = process.env.OPENCLAW_STATE_DIR;
      const shared = openOpenClawStateDatabase();
      handles.push(shared.db);
      statePath = shared.path;
      await withOpenClawAgentDatabaseAsync({ agentId: "main" }, (database) => {
        handles.push(database.db);
        agentPath = database.path;
      });
      const storePath = path.join(runStateDir!, "agents", "main", "sessions", "sessions.json");
      const sessionKey = "agent:main:exec-cleanup";
      await replaceSessionEntry(
        { sessionKey, storePath },
        { sessionId: "exec-cleanup", updatedAt: 1 },
      );
      const deletion = await deleteSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        archiveTranscript: false,
        deleteTranscriptWithoutArchive: true,
      });
      expect(deletion.deleted).toBe(true);
      await createSqliteAuditRecordWriter({
        scope: "agent-exec-cleanup",
        maxEntries: 1,
      }).register("completed", "synthetic", 1);
      expect(
        createSqliteAuditRecordStore({ scope: "agent-exec-cleanup", maxEntries: 1 }).entries(),
      ).toEqual([{ key: "completed", value: "synthetic", createdAt: 1 }]);
      return success();
    });
    expect(result.exitCode).toBe(0);
    expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("cleanup failed"));
    expect(process.env.OPENCLAW_STATE_DIR).toBe(previousStateDir);
    await expect(fs.stat(runStateDir!)).rejects.toMatchObject({ code: "ENOENT" });
    expect(independent.db.prepare("SELECT 1 AS value").get()).toEqual({ value: 1 });
  } finally {
    removed.mockRestore();
    if (agentPath) {
      await closeOpenClawAgentDatabaseByPathAsync(agentPath);
    }
    if (statePath) {
      await closeOpenClawStateDatabaseByPathAsync(statePath);
    }
    await closeOpenClawStateDatabaseByPathAsync(independent.path);
    if (runStateDir) {
      await remove(runStateDir, { recursive: true, force: true });
    }
  }
});
