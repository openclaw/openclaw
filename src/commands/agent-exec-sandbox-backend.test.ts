import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as mcpCleanup from "../agents/agent-bundle-mcp-manager-cleanup.js";
import {
  createSessionMcpRuntimeManager,
  makeManagerRuntime,
  unopenedMcpConfig,
} from "../agents/agent-bundle-mcp-manager.test-support.js";
import { createAgentCleanupScope } from "../agents/run-cleanup-timeout.js";
import { getSandboxBackendFactory, registerSandboxBackend } from "../agents/sandbox/backend.js";
import { hasExecutionIdentityAdmissionSink } from "../audit/execution-identity-admission.js";
import { resolveStateDir } from "../config/paths.js";
import { withStateDirectory } from "../config/state-dir.js";
import * as processSignalBridge from "../infra/process-signal-bridge.js";
import { captureNativeSignalBridge } from "../infra/process-signal-bridge.test-support.js";
import { PluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import { createOwnershipRecord } from "../plugins/registry-ownership.test-support.js";
import { createRuntimeTestRegistry } from "../plugins/registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { runWithGatewayDetachedWorkAdmission } from "../process/gateway-work-admission.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { runAgentExecWithMock } from "./agent-exec.test-helpers.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const id = "mxc";
const dirs = useAutoCleanupTempDirTracker(afterEach);
const acquired = vi.hoisted(() => vi.fn());
vi.mock(import("../plugins/loader.js"), async (original) => ({
  ...(await original()),
  acquirePluginRegistryForInspection: acquired,
}));
afterEach(() => {
  acquired.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  "normal",
  "persistent",
  "interrupted",
  "unsettled",
  "unsettled-without-interrupt",
  "retirement-timeout",
  "mcp-timeout",
  "temporary-mcp-error",
  "persistent-mcp-error",
] as const)(
  "retires the invocation factory according to admitted work settlement (%s)",
  async (mode) => {
    const factory = vi.fn();
    const release = vi.fn();
    const disable = vi.fn();
    const disposalState: string[] = [];
    const disposalStarted = createDeferred();
    const finishDisposal = createDeferred();
    const resumedState = createDeferred<string>();
    acquired.mockImplementation(async () => {
      registerSandboxBackend(id, { factory, capabilities: { runtimeLifetime: "command" } });
      const builder = createRuntimeTestRegistry(createPluginRuntime());
      const resources = new PluginRegistryInspectionResources(undefined);
      resources.attach(builder.registry);
      release.mockImplementation(() => resources.release());
      onTestFinished(async () => {
        await withStateDirectory(runState, () => resources.release());
        await disposePluginRegistryInstances(builder.registry);
      });
      const api = builder.createApi(createOwnershipRecord(id), { config: {} });
      api.lifecycle.registerRuntimeLifecycle({
        id: "fixture",
        cleanup: disable,
        async dispose() {
          disposalState.push(api.runtime.state.resolveStateDir());
          disposalStarted.resolve();
          if (mode === "retirement-timeout") {
            await finishDisposal.promise;
            resumedState.resolve(api.runtime.state.resolveStateDir());
          }
        },
      });
      return { registry: builder.registry, release };
    });
    const allowRead = createDeferred();
    const unsettled = mode === "unsettled" || mode === "unsettled-without-interrupt";
    if (unsettled) {
      vi.stubEnv("OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS", "750");
    }
    const entered = createDeferred();
    let observed: ReturnType<typeof getSandboxBackendFactory> = null;
    let detachedState: string | undefined;
    let detached: Promise<void> | undefined;
    const runtime = createTestRuntime();
    const signals = captureNativeSignalBridge(processSignalBridge.createProcessSignalBridge);
    vi.spyOn(processSignalBridge, "createProcessSignalBridge").mockImplementationOnce(
      signals.create,
    );
    const notice = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const previous = getSandboxBackendFactory(id);
    const plugin = fileURLToPath(new URL("../../extensions/mxc", import.meta.url));
    const operator = dirs.make("exec-backend-operator-");
    const persistent = mode.startsWith("persistent") ? dirs.make("exec-backend-state-") : undefined;
    const drainMcp = vi.spyOn(mcpCleanup, "peekSessionMcpRuntimeManager");
    const mcpFailure = mode.endsWith("-mcp-error");
    const hasLateClient = mode === "interrupted" || mode === "mcp-timeout" || mcpFailure;
    const lateClientCleanup = vi.fn(async () => {
      if (mode === "mcp-timeout") {
        disposalStarted.resolve();
        await finishDisposal.promise;
        resumedState.resolve(resolveStateDir());
      }
      if (mcpFailure) {
        throw new Error("fixture MCP cleanup failed");
      }
    });
    const scheduler = createTestGatewayScheduler();
    const lateManager = createSessionMcpRuntimeManager({
      scheduler,
      createRuntime: async (input) =>
        makeManagerRuntime(input, undefined, { joinCleanup: lateClientCleanup }),
    });
    onTestFinished(async () => {
      await lateManager.disposeAll();
      await scheduler.stop();
    });
    const audit = mode === "normal" || mode === "persistent" || mode === "interrupted";
    vi.stubEnv("OPENCLAW_STATE_DIR", operator);
    const config = path.join(operator, "openclaw.json");
    await fs.writeFile(
      config,
      JSON.stringify({
        agents: { defaults: { sandbox: { mode: "all", backend: id } } },
        logging: { audit: { executionIdentity: audit } },
        plugins: { load: { paths: [plugin] }, entries: { mxc: { enabled: true } } },
      }),
    );
    let runState = "";
    const cleanupReceipt = createAgentCleanupScope();
    const owner = cleanupReceipt.run(() =>
      runAgentExecWithMock(
        "review",
        { cwd: operator, config, json: true, stateDir: persistent },
        runtime,
        async () => {
          const state = resolveStateDir();
          if (persistent) {
            expect(state).toBe(path.resolve(persistent));
          } else {
            expect(path.dirname(state)).toBe(path.resolve(os.tmpdir()));
            expect(path.basename(state)).toMatch(/^openclaw-agent-exec-/);
          }
          runState = state;
          detached = runWithGatewayDetachedWorkAdmission(async () => {
            entered.resolve();
            await allowRead.promise;
            if (audit) {
              expect(hasExecutionIdentityAdmissionSink()).toBe(true);
            }
            if (hasLateClient) {
              await lateManager.getOrCreate({
                sessionId: "late-admitted",
                workspaceDir: operator,
                cfg: unopenedMcpConfig,
                manifestRegistry: { plugins: [] },
              });
              drainMcp.mockReturnValue(lateManager);
            }
            detachedState = resolveStateDir();
            observed = getSandboxBackendFactory(id);
          }, "test:one-shot-sandbox");
          return { payloads: [{ text: "reviewed", mediaUrl: null }], meta: { durationMs: 1 } };
        },
      ),
    );
    try {
      await Promise.race([
        entered.promise,
        owner.then(() => {
          throw new Error("Sandbox owner settled before admission");
        }),
      ]);
      await vi.waitFor(() =>
        expect(notice.mock.calls.some(([line]) => String(line).startsWith("Waiting for "))).toBe(
          true,
        ),
      );
      expect(getSandboxBackendFactory(id)).toBe(previous);
      expect(release).not.toHaveBeenCalled();
      expect(notice.mock.calls.filter(([line]) => String(line).startsWith("Waiting for "))).toEqual(
        [["Waiting for 1 background task to finish. Press Ctrl-C to stop.\n"]],
      );
      if (mode === "retirement-timeout" || mode === "mcp-timeout") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        allowRead.resolve();
        await disposalStarted.promise;
        await vi.advanceTimersByTimeAsync(10_001);
        await expect(owner).resolves.toMatchObject({
          envelope: {
            final: "reviewed",
            status: "error",
            error: { message: expect.stringContaining(`Retained state: ${runState}`) },
          },
        });
        expect((await fs.stat(runState)).isDirectory()).toBe(true);
        expect(resolveStateDir()).toBe(operator);
        finishDisposal.resolve();
        await expect(resumedState.promise).resolves.toBe(runState);
      } else if (mcpFailure) {
        allowRead.resolve();
        await expect(owner).resolves.toMatchObject({
          exitCode: 1,
          envelope: { final: "reviewed", status: "error", error: { kind: "cleanup" } },
        });
        expect(cleanupReceipt.outcome).toBe("uncertain");
        expect((await fs.stat(runState)).isDirectory()).toBe(true);
      } else if (mode === "interrupted" || unsettled) {
        if (mode !== "unsettled-without-interrupt") {
          signals.emit("SIGINT");
          await nextEventLoopTurn();
        }
        if (unsettled) {
          await expect(owner).resolves.toMatchObject({
            exitCode: 1,
            envelope: {
              final: "reviewed",
              status: "error",
              error: {
                kind: "cleanup",
                message: expect.stringContaining(`Retained state: ${runState}`),
              },
            },
          });
          if (mode === "unsettled") {
            expect(runtime.error).toHaveBeenCalledWith(
              expect.stringContaining(`Retained state: ${runState}`),
            );
          }
          expect(cleanupReceipt.outcome).toBe("uncertain");
          expect(drainMcp).not.toHaveBeenCalled();
          expect(resolveStateDir()).toBe(operator);
          expect((await fs.stat(runState)).isDirectory()).toBe(true);
        }
        expect(release).not.toHaveBeenCalled();
      }
    } finally {
      finishDisposal.resolve();
      allowRead.resolve();
      await detached;
      try {
        await expect(owner).resolves.toMatchObject({ envelope: { final: "reviewed" } });
      } finally {
        signals.dispose();
        if (runState) {
          await fs.rm(runState, { recursive: true, force: true });
        }
      }
    }
    expect(observed).toBe(unsettled ? null : factory);
    const admittedRetirement = !unsettled && mode !== "mcp-timeout";
    expect(release).toHaveBeenCalledTimes(admittedRetirement ? 1 : 0);
    expect(drainMcp).toHaveBeenCalledTimes(unsettled ? 0 : 1);
    if (hasLateClient) {
      expect(lateClientCleanup).toHaveBeenCalledOnce();
    }
    if (audit) {
      expect(hasExecutionIdentityAdmissionSink()).toBe(false);
    }
    if (admittedRetirement) {
      expect(drainMcp.mock.invocationCallOrder[0]!).toBeLessThan(
        release.mock.invocationCallOrder[0]!,
      );
    }
    expect(disposalState).toEqual(admittedRetirement ? [runState] : []);
    expect(disable).not.toHaveBeenCalled();
    expect(detachedState).toBe(runState);
    expect(resolveStateDir()).toBe(operator);
  },
);
