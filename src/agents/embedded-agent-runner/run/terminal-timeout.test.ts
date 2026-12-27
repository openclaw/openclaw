import { beforeEach, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { deriveGatewaySessionLifecycleSnapshot } from "../../../gateway/session-lifecycle-projection.js";
import * as agentEvents from "../../../infra/agent-events.js";
import { createAgentCommandLifecycle } from "../../command/lifecycle.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { log } from "../logger.js";
import { buildRunEntryTerminal, resolveRunEntryTerminalOutcome } from "../run-entry-terminal.js";
import { createUsageAccumulator, type UsageAccumulator } from "../usage-accumulator.js";
import {
  markEmbeddedRunAuthProfileSuccess,
  reportEmbeddedRunSuccessfulAuthBinding,
} from "./auth-profile-success.js";
import { resolveReplayInvalidFlag } from "./incomplete-turn-resolution.js";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { makeTerminalInput } from "./terminal-resolution.test-support.js";
import { resolveEmbeddedRunTerminalTimeout } from "./terminal-timeout.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

const timeoutTerminal = {
  kind: "timeout",
  phase: "tool_execution",
  source: "runtime",
  aborted: true,
} as const;
function child(expectsCompletionMessage: boolean) {
  return { runId: "child-1", childSessionKey: "agent:main:subagent:1", expectsCompletionMessage };
}

// mock-isolation: Observe bookkeeping calls without profile-store writes or auth-binding effects.
vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

async function resolveTerminal(
  overrides: Partial<EmbeddedRunAttemptResult>,
  options: {
    commentary?: string;
    usageAccumulator?: UsageAccumulator;
    oneShotCliRun?: boolean;
    runSideEffectEvidence?: boolean;
  } = {},
) {
  const { commentary, usageAccumulator, runSideEffectEvidence } = options;
  const assistant = buildEmbeddedRunnerAssistant({
    stopReason: "toolUse",
    content: [
      ...(commentary ? [{ type: "text" as const, text: commentary }] : []),
      { type: "toolCall", id: "read-1", name: "read", arguments: { path: "test.txt" } },
    ],
  });
  const attempt = makeEmbeddedRunnerAttempt({
    terminal: { ...timeoutTerminal },
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
    assistantTexts: commentary ? [commentary] : [],
    messagesSnapshot: [
      assistant,
      makeTextToolResult("read-1", "read", "Saved file contents", false, 0),
    ],
    toolMetas: [{ toolName: "read", toolCallId: "read-1", isError: false, replaySafe: true }],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    ...overrides,
  });
  const messages = [...attempt.messagesSnapshot];
  const input = makeTerminalInput({
    attempt,
    resolveReplayInvalid: (incompleteTurnText) =>
      resolveReplayInvalidFlag({ attempt, incompleteTurnText }),
  });
  input.runParams.oneShotCliRun = options.oneShotCliRun;
  input.prepared = await prepareAttempt({
    attempt,
    currentAttemptCompletedAssistant: attempt.currentAttemptCompletedAssistant,
    terminalState: input.terminalState,
    runParams: { oneShotCliRun: options.oneShotCliRun },
    ...(usageAccumulator ? { usageAccumulator } : {}),
  });
  const timeout = resolveEmbeddedRunTerminalTimeout({
    ...input,
    terminalPrepared: input.prepared,
    runSideEffectEvidence,
  });
  const resolved = timeout
    ? { action: "complete" as const, result: timeout }
    : await resolveEmbeddedRunTerminal(input);
  expect(resolved.action).toBe("complete");
  if (resolved.action !== "complete") {
    throw new Error("Expected terminal completion without replay");
  }
  expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  expect(attempt.messagesSnapshot).toEqual(messages);
  return { input, attempt, result: resolved.result };
}

function resolveCommandWait(options: {
  text: string;
  stopReason?: "stop" | "aborted" | "toolUse";
  oneShotCliRun?: boolean;
  lastToolError?: EmbeddedRunAttemptResult["lastToolError"];
}) {
  const { text, stopReason = "stop", oneShotCliRun = true, lastToolError } = options;
  const answer = buildEmbeddedRunnerAssistant({ stopReason, content: [{ type: "text", text }] });
  return resolveTerminal(
    {
      terminal: { ...timeoutTerminal, source: "run_budget" },
      promptTimeoutOutcome: { replayInvalid: true },
      assistantTexts: [text],
      messagesSnapshot: [answer],
      lastAssistant: answer,
      currentAttemptAssistant: answer,
      currentAttemptCompletedAssistant: answer,
      lastToolError,
    },
    { oneShotCliRun },
  );
}

function sentProgress(sourceProgress: boolean): Partial<EmbeddedRunAttemptResult> {
  const text = "I am checking.";
  return {
    didSendViaMessagingTool: true,
    didDeliverSourceReplyViaMessageTool: sourceProgress,
    messagingToolSentTexts: [text],
    messagingToolSentTargets: [
      {
        tool: "message",
        provider: "telegram",
        to: sourceProgress ? "source" : "another-conversation",
        text,
        ...(sourceProgress ? { sourceReplyFinal: false } : {}),
      },
    ],
    messagingToolSourceReplyPayloads: sourceProgress ? [{ text, sourceReplyFinal: false }] : [],
  };
}

beforeEach(() => vi.clearAllMocks());

it.each(["compaction", "tool_execution"] as const)(
  "keeps an unfinished %s timeout out of successful command settlement",
  async (phase) => {
    const explanation = phase === "compaction" ? "Check what already happened" : "unknown outcome";
    const { result } = await resolveTerminal({
      terminal: { kind: "timeout", phase, source: "runtime", aborted: true },
    });
    expect(result.meta.error).toMatchObject({ kind: "incomplete_turn", fallbackSafe: false });
    expect(result.payloads).toContainEqual({
      text: expect.stringContaining(explanation),
      isError: true,
    });
    const terminal = buildRunEntryTerminal({
      result,
      outcome: resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      runId: "compaction-timeout",
      sessionId: "session",
      requested: { provider: "openai", model: "synthetic" },
    });
    expect(terminal.outcome.status).toBe("timeout");
    const emitted: agentEvents.AgentEventPayload[] = [];
    const unsubscribe = agentEvents.onAgentEvent((event) => emitted.push(event));
    try {
      createAgentCommandLifecycle({
        runId: "compaction-timeout",
        lifecycleGeneration: agentEvents.getAgentEventLifecycleGeneration,
        startedAt: 1,
        state: {
          lifecycleFinishing: false,
          lifecycleEnded: false,
        },
      }).emitResultError(result, false, terminal);
      const event = emitted.find((candidate) => candidate.runId === "compaction-timeout");
      expect(event).toBeDefined();
      if (!event) {
        throw new Error("Missing command terminal event");
      }
      expect(deriveGatewaySessionLifecycleSnapshot({ event })).toMatchObject({
        status: "timeout",
        lastRunError: expect.stringContaining(explanation),
      });
    } finally {
      unsubscribe();
    }
    expect(result.meta.timeoutPhase).toBe(
      phase === "tool_execution" ? "tool_execution" : undefined,
    );
    expect(result.meta.providerStarted).toBeUndefined();
    expect(markEmbeddedRunAuthProfileSuccess).not.toHaveBeenCalled();
    expect(reportEmbeddedRunSuccessfulAuthBinding).not.toHaveBeenCalled();
  },
);

it("preserves native timeout details for audience filtering", async () => {
  const detail =
    "Execution time limit reached; elapsed: 1200.004s; limit: 1200s; pending stage: saving conversation progress.";
  const { result } = await resolveTerminal({
    promptTimeoutOutcome: {
      message: "The request timed out.\n\nError details: " + detail,
      replayInvalid: true,
    },
  });
  const payload = result.payloads?.find((entry) => entry.isError);
  expect(payload?.text).toContain(detail);
  expect(payload && getReplyPayloadMetadata(payload)?.providerFailure).toEqual({
    reason: "timeout",
    rawError: detail,
  });
});

it("keeps a completed answer from masking a final tool-execution timeout", async () => {
  const text = "The command is done.";
  const assistant = buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }] });
  const { result } = await resolveTerminal({
    terminal: { ...timeoutTerminal, source: "run_budget" },
    promptTimeoutOutcome: { replayInvalid: true },
    assistantTexts: [text],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
  });

  expect(result.meta).toMatchObject({
    timeoutPhase: "tool_execution",
    replayInvalid: true,
    error: { kind: "incomplete_turn", fallbackSafe: false },
  });
  expect(result.payloads).toContainEqual({
    text: expect.stringContaining("Tool execution timed out"),
    isError: true,
  });
  expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }).status).toBe(
    "timeout",
  );
  expect(markEmbeddedRunAuthProfileSuccess).not.toHaveBeenCalled();
});

it("reports a final compaction timeout even when a child owes a completion", async () => {
  const { result } = await resolveTerminal({
    terminal: { ...timeoutTerminal, phase: "compaction", source: "run_budget" },
    promptTimeoutOutcome: { replayInvalid: true },
    acceptedSessionSpawns: [child(true)],
  });
  expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }).status).toBe(
    "timeout",
  );
  expect(result.meta.timeoutPhase).toBeUndefined();
});

it.each([false, true])(
  "settles a tool timeout with a completion child (one-shot: %s)",
  async (oneShotCliRun) => {
    const { result } = await resolveTerminal(
      { acceptedSessionSpawns: [child(true)] },
      { oneShotCliRun },
    );
    if (oneShotCliRun) {
      expect(result.meta).toMatchObject({
        timeoutPhase: "tool_execution",
        error: { kind: "incomplete_turn", fallbackSafe: false },
      });
      expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }).status).toBe(
        "timeout",
      );
      expect(markEmbeddedRunAuthProfileSuccess).not.toHaveBeenCalled();
    } else {
      expect(result.meta.error).toBeUndefined();
      expect(markEmbeddedRunAuthProfileSuccess).toHaveBeenCalledOnce();
    }
  },
);

it.each([
  { name: "text", text: "Build is green.", answer: { text: "Build is green." } },
  {
    name: "media",
    text: "Here is the chart.\nMEDIA:https://example.com/chart.png",
    answer: { text: "Here is the chart.", mediaUrls: ["https://example.com/chart.png"] },
  },
  {
    name: "media-only",
    text: "MEDIA:https://example.com/chart.png",
    answer: { mediaUrls: ["https://example.com/chart.png"] },
  },
])("keeps a finished $name answer when a one-shot run times out on commands", async (test) => {
  const { result } = await resolveCommandWait({ text: test.text });
  expect(result.payloads).toEqual([
    expect.objectContaining(test.answer),
    { text: expect.stringContaining("before all commands finished"), isError: true },
  ]);
  expect(result.meta).toMatchObject({
    timeoutPhase: "tool_execution",
    replayInvalid: true,
    livenessState: "blocked",
    error: { kind: "incomplete_turn", fallbackSafe: false },
  });
  expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }).status).toBe(
    "timeout",
  );
});

it.each([
  { name: "interrupted answer", stopReason: "aborted" as const },
  { name: "mid-turn tool call", stopReason: "toolUse" as const },
  { name: "control-only reply", text: "[[reply_to_current]]" },
  { name: "Gateway run", oneShotCliRun: false },
])("does not present a $name as finished", async ({ name: _name, ...options }) => {
  const { result } = await resolveCommandWait({ text: "Partial text", ...options });
  expect(result.payloads).toEqual([
    { text: expect.stringContaining("unknown outcome"), isError: true },
  ]);
});

it("keeps the tool failure warning when a timed-out one-shot answer is silent", async () => {
  const { result } = await resolveCommandWait({
    text: "NO_REPLY",
    lastToolError: { toolName: "write", error: "disk full", mutatingAction: true },
  });
  expect(result.payloads).toEqual([
    expect.objectContaining({ text: expect.stringContaining("Write"), isError: true }),
    { text: expect.stringContaining("unknown outcome"), isError: true },
  ]);
});

it.each([true, false])(
  "keeps compaction retry guidance consistent with replayInvalid=%s",
  async (replayInvalid) => {
    const { result } = await resolveTerminal({
      terminal: { ...timeoutTerminal, phase: "compaction", source: "run_budget" },
      promptTimeoutOutcome: { replayInvalid },
    });
    const text = result.payloads?.find((payload) => payload.isError)?.text;
    expect(text).toBe(
      replayInvalid
        ? "This request timed out. Check what already happened before trying again."
        : "Context compaction timed out before a response was generated. Please try again.",
    );
    expect(result.meta).toMatchObject({
      replayInvalid,
      error: { message: text, fallbackSafe: false },
    });
    expect(result.meta.timeoutPhase).toBeUndefined();
  },
);

const writeTool = { toolName: "write", toolCallId: "write-1", isError: false, replaySafe: false };
const unreportedTool = { toolName: "edit", toolCallId: "edit-1", isError: false };

it.each<{
  work: string;
  flag: boolean;
  check: boolean;
  attempt?: Partial<EmbeddedRunAttemptResult>;
  runSideEffectEvidence?: boolean;
}>([
  { work: "nothing to repeat", flag: false, check: false },
  { work: "reads only", flag: true, check: false },
  { work: "no tools", flag: true, check: false, attempt: { toolMetas: [] } },
  { work: "a write", flag: true, check: true, attempt: { toolMetas: [writeTool] } },
  { work: "a new job", flag: true, check: true, attempt: { successfulCronAdds: 1 } },
  { work: "reads after a retry", flag: true, check: true, runSideEffectEvidence: true },
  {
    work: "a tool with no effect report",
    flag: true,
    check: false,
    attempt: { toolMetas: [unreportedTool] },
  },
  {
    work: "a background task",
    flag: true,
    check: true,
    attempt: { toolMetas: [{ ...unreportedTool, asyncStarted: true }] },
  },
  {
    work: "a new session",
    flag: true,
    check: true,
    attempt: {
      toolMetas: [unreportedTool],
      acceptedSessionSpawns: [{ childSessionKey: "agent:main:subagent:1", runId: "child-1" }],
    },
  },
  {
    work: "a write with no tool entry",
    flag: true,
    check: true,
    attempt: {
      toolMetas: [],
      currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    },
  },
])(
  "matches prompt timeout guidance to possible changes: $work",
  async ({ flag, check, attempt, runSideEffectEvidence }) => {
    const { result } = await resolveTerminal(
      {
        terminal: { ...timeoutTerminal, phase: "prompt" },
        replayMetadata: { hadPotentialSideEffects: flag, replaySafe: false },
        ...attempt,
      },
      { runSideEffectEvidence },
    );
    const text = result.payloads?.find((payload) => payload.isError)?.text;
    expect(text).toContain(
      check
        ? "Check what already happened before trying again."
        : "reached its 1s limit. Please try again, or raise the limit",
    );
    expect(result.meta).toMatchObject({ replayInvalid: true, error: { message: text } });
  },
);

it("reports the run tool summary in timeout metadata", async () => {
  const attemptToolSummary = { calls: 1, tools: ["read"], failures: 0 };
  const toolSummary = { calls: 3, tools: ["grep", "read"], failures: 1 };
  const usageAccumulator = Object.assign(createUsageAccumulator(), { toolSummary });

  const { input, result } = await resolveTerminal({}, { usageAccumulator });

  expect(input.prepared.attemptToolSummary).toStrictEqual(attemptToolSummary);
  expect(result.meta.toolSummary).toStrictEqual(toolSummary);
});

it("names the run limit that fired and how to raise it", async () => {
  const { result } = await resolveTerminal({
    terminal: { kind: "timeout", phase: "prompt", source: "run_budget", aborted: true },
  });
  const text = result.payloads?.find((payload) => payload.isError)?.text ?? "";
  expect(text).toContain("reached its 1s limit");
  expect(text).toContain("`--timeout <seconds>`");
  expect(text).toContain("`agents.defaults.timeoutSeconds`");
});

it("keeps idle timeout settings in the log, not the reply", async () => {
  const text =
    "The AI model stopped responding, so check any completed work before asking it to continue.";
  const warn = vi.spyOn(log, "warn");
  const { result } = await resolveTerminal({
    terminal: { kind: "timeout", phase: "prompt", source: "idle", aborted: true },
  });
  expect(result.payloads?.find((payload) => payload.isError)?.text).toBe(text);
  expect(result.meta.error?.message).toBe(text);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("timeoutSeconds"));
});

it("keeps an external cancellation during compaction distinct from a timeout", async () => {
  const text = "Completed answer must not escape an external cancellation.";
  const assistant = buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }] });
  const { result } = await resolveTerminal({
    terminal: { kind: "aborted", source: "external", timeoutObservation: "compaction" },
    assistantTexts: [text],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
  });
  expect(result.meta.aborted).toBe(true);
  expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false })).toMatchObject({
    reason: "aborted",
    status: "error",
  });
  expect(result.payloads ?? []).toEqual([]);
});

it.each(["delivered", "pending"] as const)(
  "preserves %s reply custody after a compaction timeout",
  async (sourceReplyDeliveryState) => {
    const { result } = await resolveTerminal({
      terminal: { kind: "timeout", phase: "compaction", source: "runtime", aborted: true },
      sourceReplyDeliveryState,
    });
    expect(result.meta.error).toBeUndefined();
  },
);

it.each<[string, number, Partial<EmbeddedRunAttemptResult>?, string?]>([
  ["plain", 1],
  [
    "compaction failure",
    1,
    {
      terminal: {
        ...timeoutTerminal,
        failure: { source: "compaction", error: "synthetic bridge interrupted" },
      },
    },
  ],
  ["tool warning", 2, { lastToolError: { toolName: "read", error: "Earlier read failed" } }],
  [
    "quiet child",
    1,
    {
      acceptedSessionSpawns: [child(false)],
      replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    },
  ],
  ["source progress", 2, sentProgress(true)],
  ["other conversation", 1, sentProgress(false)],
  ["pre-tool commentary", 1, {}, "I'll read that."],
  ["scheduled job", 1, { successfulCronAdds: 1 }],
  ["tool media", 2, { toolMediaUrls: ["https://example.invalid/tool-output.png"] }],
])(
  "reports an unfinished tool timeout without success bookkeeping (%s)",
  async (name, payloads, overrides, commentary) => {
    const { input, attempt, result } = await resolveTerminal(
      { toolMediaUrls: [], ...overrides },
      { commentary },
    );

    expect(result.payloads).toHaveLength(payloads);
    if (name === "tool media") {
      expect(result.payloads?.[0]?.mediaUrls).toEqual(attempt.toolMediaUrls);
    }
    expect(result.payloads?.at(-1)).toEqual({
      text: "Tool execution timed out with an unknown outcome. Check the current state before repeating the operation.",
      isError: true,
    });
    expect(result.meta).toMatchObject({
      modelFallbackStopReason: "agent_run_terminal_timeout",
      livenessState: "blocked",
      timeoutPhase: "tool_execution",
      error: { kind: "incomplete_turn", fallbackSafe: false },
    });
    expect(result.meta.executionTrace?.attempts ?? []).not.toContainEqual(
      expect.objectContaining({ result: "success" }),
    );
    expect(input.setTerminalLifecycleMeta).toHaveBeenCalledWith(
      expect.objectContaining({ livenessState: "blocked" }),
    );
    expect(markEmbeddedRunAuthProfileSuccess).not.toHaveBeenCalled();
    expect(reportEmbeddedRunSuccessfulAuthBinding).not.toHaveBeenCalled();
    expect(result.messagingToolSentTargets).toEqual(attempt.messagingToolSentTargets);
  },
);

it.each([
  "delivered",
  "pending",
  "quiet child",
  "scheduled job",
  "ok",
  "timeout",
  "compaction",
] as const)("preserves custody or yielded work (%s)", async (work) => {
  const custody = work === "delivered" || work === "pending";
  const { result } = await resolveTerminal(
    custody
      ? { sourceReplyDeliveryState: work }
      : {
          terminal:
            work === "compaction"
              ? { ...timeoutTerminal, phase: "compaction" }
              : work === "timeout"
                ? { ...timeoutTerminal }
                : { kind: "ok" },
          yieldDetected: true,
          successfulCronAdds: work === "scheduled job" ? 1 : undefined,
          acceptedSessionSpawns: work === "scheduled job" ? [] : [child(work !== "quiet child")],
        },
  );
  expect(result.meta.error).toBeUndefined();
  if (!custody) {
    expect(result.meta.livenessState).toBe("paused");
  }
  expect(result.payloads ?? []).toEqual([]);
  expect(markEmbeddedRunAuthProfileSuccess).toHaveBeenCalledOnce();
});

it.each(["ok", "compaction"] as const)(
  "keeps a successful final answer after %s and successful bookkeeping",
  async (phase) => {
    const text = "The file contains Saved file contents.";
    const assistant = buildEmbeddedRunnerAssistant({ content: [{ type: "text", text }] });
    const { result } = await resolveTerminal({
      terminal: phase === "ok" ? { kind: "ok" } : { ...timeoutTerminal, phase },
      assistantTexts: [text],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
    });
    expect(result.payloads).toEqual(phase === "ok" ? [{ text, replyToTag: false }] : [{ text }]);
    expect(result.meta.error).toBeUndefined();
    expect(result.meta.livenessState).toBe(phase === "ok" ? "working" : "paused");
    expect(resolveRunEntryTerminalOutcome({ result, fallbackExhausted: false }).status).toBe("ok");
    expect(markEmbeddedRunAuthProfileSuccess).toHaveBeenCalledOnce();
    expect(reportEmbeddedRunSuccessfulAuthBinding).toHaveBeenCalledOnce();
  },
);
