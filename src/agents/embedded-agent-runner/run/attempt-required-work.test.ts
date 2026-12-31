import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { usePreparedGatewayShellPath } from "../../../infra/gateway-shell-path.test-support.js";
import type { RunExit, SpawnInput } from "../../../process/supervisor/types.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { createExecTool } from "../../bash-tools.exec-run.js";
import { createRunExit } from "../../bash-tools.exec-runtime.test-support.js";
import * as codeModeState from "../../code-mode-state.js";
import { applyCodeModeCatalog } from "../../code-mode.js";
import { createCodeModeHarness, resetCodeModeTestState } from "../../code-mode.test-support.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { detachActiveEmbeddedRun } from "../runs.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";

usePreparedGatewayShellPath();

const processOwner = vi.hoisted(() => ({
  wait: vi.fn<() => Promise<RunExit>>(),
  output: undefined as SpawnInput["onStdout"],
}));
vi.mock("../../../process/supervisor/index.js", () => ({
  getProcessSupervisor: () => ({
    spawn: async (input: SpawnInput) => {
      processOwner.output = input.onStdout;
      return {
        runId: "required-command",
        startedAtMs: Date.now(),
        activity: { resultSettled: false, lastOutputAtMs: Date.now() },
        wait: processOwner.wait,
        cancel: vi.fn(),
      };
    },
    cancel: vi.fn(),
    cancelScope: vi.fn(),
  }),
}));
vi.mock("../../../infra/shell-env.js", () => ({
  getShellPathFromLoginShell: vi.fn(() => null),
  resolveShellEnvFallbackTimeoutMs: vi.fn(() => 0),
  shouldEnableShellEnvFallback: vi.fn(() => false),
  shouldDeferShellEnvFallback: vi.fn(() => false),
}));
vi.mock("../../bash-tools.exec-host-gateway.js", () => ({
  processGatewayAllowlist: vi.fn(async () => ({})),
}));

registerAgentSessionLoopTestLifecycle();
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetCodeModeTestState();
  resetProcessRegistryForTests();
});

it.each(["direct", "cell", "nested", "detached"] as const)(
  "keeps required results owned through real finalization (%s)",
  async (mode) => {
    const required = mode !== "detached";
    const nested = mode !== "direct";
    const completed = createDeferredCore<RunExit>();
    const spawned = createDeferredCore();
    const parked = createDeferredCore();
    processOwner.wait.mockReset().mockImplementation(() => {
      spawned.resolve();
      return completed.promise;
    });
    const waitForSettlement = codeModeState.waitForPendingBridgeSettlement;
    vi.spyOn(codeModeState, "waitForPendingBridgeSettlement").mockImplementation((...args) => {
      parked.resolve();
      return waitForSettlement(...args);
    });
    const shell = createExecTool({
      host: "gateway",
      security: "full",
      ask: "off",
      notifyOnExit: false,
      allowBackground: true,
      scopeKey: "agent:main:main",
      sessionKey: "agent:main:main",
    });
    const h = createCodeModeHarness();
    if (nested) {
      applyCodeModeCatalog({ ...h.ctx, tools: [...h.tools, shell] });
    }
    const { session } = await createTestSession({ customTools: nested ? h.tools : [shell] });
    const replyOperation = createReplyOperation({
      sessionId: "session-output-schema",
      sessionKey: "agent:main:main",
      resetTriggered: false,
    });
    onTestFinished(() => replyOperation.complete());
    const prepared = prepareCatalogExecutor({ activeSession: session, replyOperation });
    const finalRequested = createDeferredCore();
    let requests = 0;
    let finished = false;
    const command = {
      command: "verify-result",
      ...(mode === "detached"
        ? { background: true }
        : mode === "cell"
          ? {}
          : { awaitResults: true }),
    };
    const toolCall = {
      type: "toolCall" as const,
      id: "start-command",
      name: "exec",
      arguments: nested
        ? {
            code: `return await exec(${JSON.stringify(command)});`,
            awaitResults: mode !== "nested",
            title: "Collect required verification",
          }
        : command,
    };
    streamMocks.streamSimple.mockImplementation((model, context) => {
      const first = ++requests === 1;
      if (!first) {
        finalRequested.resolve();
        if (required) {
          expect(JSON.stringify(context.messages)).toContain("REQUIRED_RESULT");
        }
      }
      return createAssistantResultStream(
        createAssistant(model, first ? [toolCall] : "Done.", first ? "toolUse" : "stop"),
      );
    });
    const running = session.prompt("Run verification and report its result.").then(() => {
      finished = true;
    });
    const finish = () => {
      processOwner.output?.("REQUIRED_RESULT");
      completed.resolve(createRunExit({ stdout: "REQUIRED_RESULT" }));
    };
    try {
      const pending = nested ? parked : spawned;
      await (required ? pending : finalRequested).promise;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ requests, finished, activeRuns: codeModeState.activeRuns.size }).toEqual({
        requests: required ? 1 : 2,
        finished: !required,
        activeRuns: 0,
      });
      vi.useRealTimers();
      finish();
      await running;
      await prepared.subscription.waitForPendingEvents();
      expect(requests).toBe(2);
    } finally {
      vi.useRealTimers();
      finish();
      await running;
      prepared.subscription.unsubscribe();
      detachActiveEmbeddedRun("session-output-schema", prepared.queueHandle, "agent:main:main");
    }
  },
);
