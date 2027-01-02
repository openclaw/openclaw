import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHarness, AgentHarnessAttemptParams } from "../harness/types.js";
import {
  resetSharedRunIntegrationHarnessMocks,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

type Call = {
  id?: string;
  tool: string;
  args?: Record<string, unknown>;
  native?: true;
  finished?: "success" | "failure" | "refused" | "preview";
};

const calls: Array<{ state: string; call?: Call; reports: number }> = [
  { state: "no tool call", reports: 0 },
  {
    state: "a refused send",
    call: { tool: "message", args: { action: "send" }, finished: "refused" },
    reports: 0,
  },
  { state: "an open read", call: { tool: "message", args: { action: "read" } }, reports: 0 },
  {
    state: "a finished read that wrote a file",
    call: { tool: "message", args: { action: "read", output: "file" }, finished: "success" },
    reports: 1,
  },
  { state: "an open send", call: { tool: "message", args: { action: "send" } }, reports: 1 },
  ...["attempt", "continuation"].map((id) => ({
    state: `an open send with the ID "${id}"`,
    call: { id, tool: "message", args: { action: "send" } },
    reports: 1,
  })),
  { state: "an open call without arguments", call: { tool: "read" }, reports: 1 },
  { state: "an open native search", call: { tool: "web_search", native: true }, reports: 0 },
  { state: "an open native command", call: { tool: "bash", native: true }, reports: 1 },
  {
    state: "a finished read",
    call: { tool: "message", args: { action: "read" }, finished: "success" },
    reports: 0,
  },
  {
    state: "a finished send",
    call: { tool: "message", args: { action: "send" }, finished: "success" },
    reports: 1,
  },
  {
    state: "a previewed send",
    call: { tool: "message", args: { action: "send", dryRun: true }, finished: "preview" },
    reports: 0,
  },
  {
    state: "a send that only asked for a preview",
    call: { tool: "message", args: { action: "send", dryRun: true }, finished: "success" },
    reports: 1,
  },
  {
    state: "a failed read",
    call: { tool: "message", args: { action: "read" }, finished: "failure" },
    reports: 0,
  },
  {
    state: "a failed send",
    call: { tool: "message", args: { action: "send" }, finished: "failure" },
    reports: 1,
  },
];
const endings = ["completed", "deadline, partial result", "deadline, thrown", "stop", "overload"];

describe("possible effects when an attempt ends", () => {
  let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
  let registerAgentHarness: typeof import("../harness/registry.js").registerAgentHarness;
  let toolCallState: typeof import("../agent-tools.before-tool-call.state.js");
  let receipts: typeof import("../tool-effect-receipt.js");
  let session: Awaited<ReturnType<typeof createSharedRunIntegrationSession>>;

  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
    ({ registerAgentHarness } = await import("../harness/registry.js"));
    receipts = await import("../tool-effect-receipt.js");
    toolCallState = await import("../agent-tools.before-tool-call.state.js");
  });
  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    useOpenAIPlatformAuthFixture();
    session = await createSharedRunIntegrationSession();
  });
  afterEach(async () => {
    toolCallState.resetAdjustedParamsByToolCallIdForTests();
    await session?.cleanup();
  });

  function play(attempt: AgentHarnessAttemptParams, call: Call) {
    const id = call.id ?? "call-1";
    attempt.onExecutionPhase?.({
      phase: "tool_execution_started",
      tool: call.tool,
      ...(call.native ? { itemId: id } : { toolCallId: id }),
    });
    if (call.args && call.finished !== "refused") {
      toolCallState.recordAdjustedParamsForToolCall(id, call.args, attempt.runId);
    }
    if (call.finished) {
      attempt.observeToolTerminal?.({
        toolCallId: id,
        toolName: call.tool,
        arguments: call.args,
        executionStarted: call.finished !== "refused",
        ...(call.finished === "preview"
          ? { result: receipts.markToolCompletedWithoutEffect({ content: [], details: {} }) }
          : {}),
        outcome: call.finished === "success" || call.finished === "preview" ? "success" : "failure",
      });
    }
  }

  it.each(endings.flatMap((ending) => calls.map((entry) => Object.assign({ ending }, entry))))(
    "reports $reports after $state and $ending",
    async ({ ending, call, reports }) => {
      const stop = new AbortController();
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attempt) => {
        if (call) {
          play(attempt, call);
        }
        if (ending.startsWith("deadline") || ending === "stop") {
          stop.abort(new Error(ending));
        }
        if (ending === "deadline, thrown" || ending === "stop") {
          throw stop.signal.reason;
        }
        return session.makeAttemptResult({
          assistantTexts: ending === "completed" ? ["done"] : [],
          replayMetadata: { replaySafe: true, hadPotentialSideEffects: false },
          ...(ending === "deadline, partial result"
            ? { terminal: { kind: "timeout", phase: "prompt", source: "runtime" } }
            : {}),
          ...(ending === "overload"
            ? { terminal: { kind: "failed", source: "prompt", error: new Error("overloaded") } }
            : {}),
        });
      });
      registerAgentHarness({
        id: "effect-fixture",
        label: "Effect fixture",
        supports: () => ({ supported: true }),
        runAttempt,
      });
      const onPotentialSideEffects = vi.fn();
      await runEmbeddedAgent({
        ...session.runParams,
        provider: "openai",
        model: "gpt-5.5",
        agentHarnessId: "effect-fixture",
        abortSignal: stop.signal,
        onPotentialSideEffects,
      }).catch(() => undefined);
      expect(runAttempt).toHaveBeenCalled();
      expect(onPotentialSideEffects.mock.calls.length > 0).toBe(reports > 0);
    },
  );
});
