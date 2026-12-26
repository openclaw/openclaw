import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { resolveSourceReplyExpectation } from "../../../auto-reply/reply/source-reply-delivery-mode.js";
import { SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import * as modelsConfig from "../../models-config-state.js";
import { CUT_OFF_SUMMARY_NOTICE_TEXT } from "../../reply-completion.js";
import { makeEmbeddedRunnerAttempt } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { createUncheckedFileChanges } from "../../unchecked-file-changes.js";
import type { NormalizedUsage } from "../../usage.js";
import {
  mergeAttemptToolSummaryIntoAccumulator,
  mergeUsageIntoAccumulator,
} from "../usage-accumulator.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import { EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS } from "./lane-runtime.js";
import { buildTraceToolSummary } from "./run-attempt-result.js";
import { useFinalizationAdmission } from "./settled-finalization-harness.test-support.js";
import {
  prepareTerminalWithSettledTurnFinalization as finalize,
  requestSettledTurnFinalizationContext,
} from "./settled-turn-finalization.js";
import {
  createSettledFinalizationTestInput as makeInput,
  createSettledProviderFailureAttempt as providerFailure,
  projectSettledProviderFailureAttempt as projectFailure,
} from "./settled-turn-finalization.test-support.js";
import {
  finalizationReply,
  settledBatch,
  textAssistant,
  toolAssistant as callAssistant,
} from "./settled-turn-fixtures.test-support.js";
import { isEmbeddedRunTerminalTimeout } from "./terminal-outcome.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import { makeTerminalInput } from "./terminal-resolution.test-support.js";
import { createPendingToolMediaCarry } from "./tool-media-payloads.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const backendMocks = vi.hoisted(() => ({
  finalize: vi.fn(),
  resolveRuntimeModelAttempt: vi.fn(
    (runtimePlan?: {
      resolvedRef?: { provider?: string; modelId?: string };
      auth?: { credentialSource?: unknown };
    }) =>
      runtimePlan?.resolvedRef?.provider &&
      runtimePlan.resolvedRef.modelId &&
      runtimePlan.auth?.credentialSource
        ? {
            provider: runtimePlan.resolvedRef.provider,
            model: runtimePlan.resolvedRef.modelId,
            credentialSource: runtimePlan.auth.credentialSource,
          }
        : undefined,
  ),
}));
const transcriptMocks = vi.hoisted(() => ({
  append: vi.fn(),
}));

vi.mock("./backend.js", () => ({
  resolveRuntimeModelAttempt: backendMocks.resolveRuntimeModelAttempt,
}));
// mock-isolation: finalization fixtures must not load or invoke the live agent harness.
vi.mock("../../harness/selection.js", () => ({
  runAgentHarnessSettledTurnFinalization: backendMocks.finalize,
}));
// mock-isolation: record synthetic mirror writes without loading transcript persistence.
vi.mock("../../../plugin-sdk/session-transcript-runtime.js", () => ({
  appendAssistantMirrorMessageByIdentity: transcriptMocks.append,
}));

function makeAttempt(
  overrides: Partial<EmbeddedRunAttemptWithReceiptEvidence>,
): EmbeddedRunAttemptWithReceiptEvidence {
  return makeEmbeddedRunnerAttempt(overrides);
}

function expectPayload(
  result: Awaited<ReturnType<typeof finalize>>,
  ...payloads: Record<string, unknown>[]
) {
  expect(result.prepared.payloadsWithToolMedia).toEqual(
    payloads.map((payload) => expect.objectContaining(payload)),
  );
}

function settledAttempt(failed = true): EmbeddedRunAttemptWithReceiptEvidence {
  const batch = settledBatch(["tool-read", "read"], ["tool-exec", "exec", failed]);
  return makeAttempt({
    ...batch,
    terminal: failed
      ? {
          kind: "failed",
          source: "compaction",
          error: new Error("native context compaction failed"),
        }
      : { kind: "ok" },
    sessionIdUsed: "session-settled",
    sessionFileUsed: "/tmp/session-settled.jsonl",
    toolMetas: [
      { toolName: "read", isError: false, replaySafe: true },
      { toolName: "exec", isError: failed, replaySafe: false },
    ],
    currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    settledTurnFinalizationContext: {
      source: "openclaw-transcript",
      messages: batch.messagesSnapshot,
    },
    lastToolError: failed
      ? { toolName: "exec", error: "post-processing error", errorCode: "SYSTEM_RUN_DENIED" }
      : undefined,
    assistantTurns: 1,
  });
}

const getContext = useFinalizationAdmission([backendMocks.finalize, transcriptMocks.append]);
const CONNECTION_ERROR = "Couldn't connect to the AI service.";

function finalizationInput(
  attempt = settledAttempt(),
  policy: Partial<Parameters<typeof finalize>[0]["terminalBase"]["runParams"]> = {},
) {
  const input = makeInput(attempt, getContext());
  Object.assign(input.terminalBase.runParams, { onAttemptTerminalReplaced: vi.fn(), ...policy });
  return input;
}

describe("prepareTerminalWithSettledTurnFinalization", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    [undefined, SILENT_REPLY_TOKEN, false],
    ["mcp.authLogin", SILENT_REPLY_TOKEN, false],
    ["plugins.install", SILENT_REPLY_TOKEN, false],
    ["mcp.authLogin", "", true],
  ] as const)(
    "settles an inline view in webchat (source=%s, final=%j, generates a reply=%s)",
    async (sourceTool, finalText, shouldFinalize) => {
      const inputProvenance = sourceTool
        ? { kind: "internal_system" as const, sourceTool }
        : undefined;
      const callId = "show-card";
      const toolName = "show_connection";
      const view = {
        pluginId: "fixture",
        viewId: "connection",
        version: 1,
        payload: {},
        summary: "Connection controls.",
      };
      const assistant = textAssistant(finalText);
      const messages = [
        callAssistant([callId, toolName]),
        {
          ...makeTextToolResult(callId, toolName, view.summary, false, 1),
          details: {
            pluginInlineView: view,
            pluginInlineViewInvocation: { pluginId: view.pluginId, toolCallId: callId, toolName },
          },
        },
        assistant,
      ];
      const attempt = makeAttempt({
        messagesSnapshot: messages,
        settledTurnFinalizationContext: { source: "openclaw-transcript", messages },
        assistantTexts: finalText ? [finalText] : [],
        lastAssistant: assistant,
        currentAttemptAssistant: assistant,
        currentAttemptCompletedAssistant: assistant,
        toolMetas: [{ toolCallId: callId, toolName, replaySafe: false }],
        itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      });
      const input = finalizationInput(attempt, {
        trigger: "user",
        messageChannel: "webchat",
        inputProvenance,
        terminalReplyExpectation: resolveSourceReplyExpectation({
          ctx: { Provider: "webchat", InputProvenance: inputProvenance },
          cfg: {},
        }),
        sourceReplyDeliveryMode: "automatic",
      });
      backendMocks.finalize.mockResolvedValue(finalizationReply("answered", "Recovered reply."));
      const settled = await finalize(input);
      expect(backendMocks.finalize).toHaveBeenCalledTimes(shouldFinalize ? 1 : 0);
      expect(settled.finalizationOutcome).toBe(shouldFinalize ? "answered" : "not-attempted");
      const resolved = await resolveEmbeddedRunTerminal(
        makeTerminalInput({
          runParams: input.terminalBase.runParams,
          attempt: settled.attempt,
          prepared: settled.prepared,
          terminalState: settled.terminalState,
          settledTurnFinalizationOutcome: settled.finalizationOutcome,
        }),
      );
      assert(resolved.action === "complete");
      expect(resolved.result.meta.error).toBeUndefined();
      if (shouldFinalize) {
        expect(resolved.result.payloads?.map((p) => p.text)).toEqual(["Recovered reply."]);
      } else {
        expect(resolved.result.meta.terminalReply).toEqual({ disposition: "silent" });
        expect(resolved.result.payloads).toBeUndefined();
      }
    },
  );

  it.each([
    {
      name: "Copilot two-call aggregate",
      api: "openai-completions",
      usage: { input: 700, output: 70, total: 770 },
      expectedInput: 400,
      expectedContext: undefined,
      expectedTotal: 1100,
    },
    {
      name: "Copilot missing earlier receipt",
      api: "openai-completions",
      usage: { usageReport: { state: "unavailable" as const } },
      expectedInput: 400,
      expectedContext: undefined,
      expectedTotal: undefined,
    },
    {
      name: "native single call",
      api: "openai-completions",
      usage: { input: 400, output: 40, total: 440 },
      expectedInput: 400,
      expectedContext: undefined,
      expectedTotal: 770,
    },
    {
      name: "Codex explicit context",
      api: "openai-codex-responses",
      usage: {
        input: 700,
        output: 70,
        total: 770,
        contextUsage: { state: "available" as const, promptTokens: 80, totalTokens: 90 },
      },
      expectedTotal: 1100,
      expectedInput: 700,
      expectedContext: { state: "available", promptTokens: 80, totalTokens: 90 },
    },
    {
      name: "Claude CLI explicit context",
      api: "cli",
      usage: {
        input: 700,
        output: 70,
        total: 770,
        contextUsage: { state: "available" as const, promptTokens: 90, totalTokens: 100 },
      },
      expectedPrompt: 90,
      expectedTotal: 1100,
      expectedInput: 700,
      expectedContext: { state: "available", promptTokens: 90, totalTokens: 100 },
    },
  ])(
    "keeps finalization context separate from billing: $name",
    async ({ api, usage, expectedInput, expectedContext, expectedTotal, expectedPrompt }) => {
      const input = finalizationInput(settledAttempt(false));
      input.lastRunPromptUsage = { input: 200, output: 20, total: 220 };
      mergeUsageIntoAccumulator(input.terminalBase.usageAccumulator, {
        input: 300,
        output: 30,
        total: 330,
      });
      const assistant = textAssistant("finished");
      Object.assign(assistant, { api });
      Object.assign(assistant.usage, {
        input: 400,
        output: 40,
        totalTokens: 440,
        ...(api === "cli" ? { contextUsage: expectedContext } : {}),
      });
      backendMocks.finalize.mockResolvedValueOnce(
        finalizationReply("answered", "finished", { assistant, usage }),
      );
      const actual = await finalize(input);
      expect(actual.lastRunPromptUsage?.input).toBe(expectedInput);
      expect(actual.lastRunPromptUsage?.contextUsage).toEqual(expectedContext);
      expect(actual.prepared.agentMeta.usage?.total).toBe(expectedTotal);
      expect(actual.prepared.agentMeta.promptTokens).toBe(expectedPrompt ?? 400);
    },
  );

  it("keeps prior context when finalization returns no assistant", async () => {
    const input = finalizationInput(settledAttempt(false));
    input.lastRunPromptUsage = { input: 200, output: 20, total: 220 };
    mergeUsageIntoAccumulator(input.terminalBase.usageAccumulator, {
      input: 300,
      output: 30,
      total: 330,
    });
    backendMocks.finalize.mockRejectedValueOnce(
      new Error("Settled-turn finalization attempt returned no completed assistant message"),
    );
    const actual = await finalize(input);
    expect(actual.finalizationOutcome).toBe("failed");
    expect(actual.lastRunPromptUsage).toEqual({ input: 200, output: 20, total: 220 });
    expect(actual.prepared.agentMeta.usage?.total).toBe(330);
  });

  it.each<{ name: string; usage: NormalizedUsage; expected?: number }>([
    {
      name: "recorded zero",
      usage: { input: 100, cost: { total: 0, totalOrigin: "provider-billed" } },
      expected: 0,
    },
    {
      name: "recorded paid",
      usage: { input: 100, cost: { total: 0.007, totalOrigin: "provider-billed" } },
      expected: 0.007,
    },
    {
      name: "partial hosted search",
      usage: { input: 100, costStatus: "partial", cost: { total: 0.007 } },
    },
    { name: "final unknown", usage: { input: 100, costStatus: "unavailable" } },
  ])("settles $name before optional pricing", async ({ usage, expected }) => {
    using source = vi.spyOn(modelsConfig, "captureModelsJsonCostSource");
    const input = finalizationInput(settledAttempt(false), {
      resolveReplyDelivery: async () => "delivered",
    });
    mergeUsageIntoAccumulator(input.terminalBase.usageAccumulator, usage);
    const result = await finalize(input);
    expect(result.prepared.agentMeta.costUsd).toBe(expected);
    expect(result.prepared.agentMeta.usage?.cost).toEqual(usage.cost);
    expect(source).not.toHaveBeenCalled();
    expect(backendMocks.finalize).not.toHaveBeenCalled();
  });

  it.each(["delivered", "pending", "missing"] as const)(
    "requests settled context only when source delivery is missing (%s)",
    async (delivery) => {
      const attempt = settledAttempt(false);
      const context = attempt.settledTurnFinalizationContext;
      attempt.settledTurnFinalizationContext = { source: "unavailable" };
      const input = finalizationInput(attempt);
      input.terminalBase.runParams.resolveReplyDelivery = async () => delivery;
      const capture = vi.fn(async () => context);
      backendMocks.finalize.mockResolvedValue(
        finalizationReply("answered", "The tools completed successfully.", {
          assistantTranscriptOwned: true,
        }),
      );
      await requestSettledTurnFinalizationContext(
        { ...input.terminalBase, ...input.initial, lastRunPromptUsage: input.lastRunPromptUsage },
        input.finalization,
        capture,
      );
      const result = await finalize(input);
      const missing = delivery === "missing";
      expect(capture).toHaveBeenCalledTimes(missing ? 1 : 0);
      expect(backendMocks.finalize).toHaveBeenCalledTimes(missing ? 1 : 0);
      expect(result.finalizationOutcome).toBe(missing ? "answered" : "not-attempted");
      if (missing) {
        expect(attempt.settledTurnFinalizationContext).toBe(context);
        expect(result.attempt.assistantTexts).toEqual(["The tools completed successfully."]);
      }
    },
  );

  function cutOffAttempt(stopReason: "length" | "stop") {
    const attempt = settledAttempt(false);
    const cutOff = textAssistant(undefined, {
      stopReason,
      content: [{ type: "thinking", thinking: "Next", thinkingSignature: "opaque" }],
    });
    return Object.assign(attempt, {
      lastAssistant: cutOff,
      currentAttemptAssistant: cutOff,
      currentAttemptCompletedAssistant: cutOff,
      messagesSnapshot: [...attempt.messagesSnapshot, cutOff],
    });
  }

  it.each(["length", "stop"] as const)(
    "labels a recovered summary only when the settled turn was cut off (%s)",
    async (stopReason) => {
      backendMocks.finalize.mockResolvedValueOnce(
        finalizationReply("answered", "All steps are complete."),
      );

      const result = await finalize(finalizationInput(cutOffAttempt(stopReason)));

      expect(result.finalizationOutcome).toBe("answered");
      expect(result.prepared.payloadsWithToolMedia?.map((payload) => payload.text)).toEqual(
        stopReason === "length"
          ? ["All steps are complete.", CUT_OFF_SUMMARY_NOTICE_TEXT]
          : ["All steps are complete."],
      );
    },
  );

  it("asks the tools-off finalizer to name edits made after the last check", async () => {
    const finalizeReasoningOnlyStop = async (edited: boolean) => {
      const uncheckedFileChanges = createUncheckedFileChanges();
      uncheckedFileChanges.observe({ toolName: "exec", command: { exited: true } });
      if (edited) {
        uncheckedFileChanges.observe({ toolName: "apply_patch", changedPaths: ["src/parse.py"] });
      }
      const input = finalizationInput(cutOffAttempt("stop"));
      Object.assign(input.finalization.preparedAttempt, {
        oneShotCliRun: true,
        completionCheck: { unfinishedPlan: false, uncheckedFileChanges },
      });
      const answer = edited
        ? "Fixed the parser. The src/parse.py edit after the last test run is untested."
        : "Fixed the parser and the tests pass.";
      backendMocks.finalize.mockClear();
      backendMocks.finalize.mockResolvedValueOnce(finalizationReply("answered", answer));
      const result = await finalize(input);
      return {
        requests: backendMocks.finalize.mock.calls.length,
        prompt: String(backendMocks.finalize.mock.calls[0]?.[0]?.prompt),
        tools: backendMocks.finalize.mock.calls[0]?.[0]?.disableTools,
        payloads: result.prepared.payloadsWithToolMedia?.map((payload) => payload.text),
        laterNotice: uncheckedFileChanges.takeNotice(),
      };
    };

    const checked = await finalizeReasoningOnlyStop(false);
    const edited = await finalizeReasoningOnlyStop(true);

    expect(checked.prompt).not.toContain("Runtime notice");
    expect(edited.prompt).toBe(
      `${checked.prompt}\n\nRuntime notice: 1 file changed after your last command ran (src/parse.py). Say which of these changes are untested in your final answer.`,
    );
    expect(edited.requests).toBe(checked.requests);
    expect(edited.requests).toBe(1);
    expect(edited.tools).toBe(true);
    expect(edited.payloads).toEqual([
      "Fixed the parser. The src/parse.py edit after the last test run is untested.",
    ]);
    expect(edited.laterNotice).toBeUndefined();
  });

  it("holds the cut-off notice back with a summary whose source reply was already delivered", async () => {
    const input = finalizationInput(cutOffAttempt("length"));
    input.terminalBase.runParams.resolveReplyDelivery = vi
      .fn()
      .mockResolvedValueOnce("missing")
      .mockResolvedValue("delivered");
    backendMocks.finalize.mockResolvedValueOnce(
      finalizationReply("answered", "All steps are complete."),
    );

    const result = await finalize(input);

    expect(result.finalizationOutcome).toBe("answered");
    expect(result.prepared.payloadsWithToolMedia ?? []).toEqual([]);
  });

  it.each(["answered", "empty"] as const)(
    "carries only a real finalizer answer across message-tool-only suppression (%s)",
    async (outcome) => {
      const attempt = settledAttempt(false);
      attempt.messagingToolSentTargets = [
        { tool: "message", provider: "telegram", to: "source", sourceReplyFinal: false },
      ];
      attempt.messagingToolSentTexts = ["Started the run, I will report back."];
      attempt.sourceReplyDeliveryState = "missing";
      attempt.settledTurnFinalizationContext = { source: "harness", data: [] } as never;
      const input = finalizationInput(attempt, { sourceReplyDeliveryMode: "message_tool_only" });
      backendMocks.finalize.mockResolvedValueOnce(
        outcome === "answered"
          ? finalizationReply("answered", "Update: shipped.")
          : finalizationReply("empty"),
      );

      const result = await finalize(input);

      if (outcome === "answered") {
        expect(result.finalizationOutcome).toBe("answered");
        expectPayload(result, { text: "Update: shipped." });
        expect(
          getReplyPayloadMetadata(result.prepared.payloadsWithToolMedia![0]!)
            ?.deliverDespiteSourceReplySuppression,
        ).toBe(true);
      } else {
        expect(result.finalizationOutcome).toBe("failed");
        expect(result.prepared.finalAssistantVisibleText).toBe("");
        expect(
          (result.prepared.payloadsWithToolMedia ?? []).filter(
            (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression,
          ),
        ).toEqual([]);
      }
    },
  );

  it("does not finalize an empty post-tool turn when media was delivered", async () => {
    const assistant = textAssistant();
    const attempt = makeAttempt({
      assistantTexts: [],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      toolMetas: [{ toolName: "tts", isError: false, replaySafe: false }],
      itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
      hasToolMediaBlockReply: true,
    });
    const result = await finalize(finalizationInput(attempt));

    expect(backendMocks.finalize).not.toHaveBeenCalled();
    expect(result.finalizationOutcome).toBe("not-attempted");
    expect(result.prepared.payloadsWithToolMedia).toEqual([]);
  });

  it.each([
    { delivery: "delivered", observation: "absent", expected: "delivered" },
    { delivery: "delivered", observation: "missing", expected: "delivered" },
    { delivery: "pending", observation: "absent", expected: "pending" },
    { delivery: "pending", observation: "missing", expected: "pending" },
    { delivery: "pending", observation: "delivered", expected: "delivered" },
    { delivery: "missing", observation: "absent", expected: "missing" },
    { delivery: "missing", observation: "delivered", expected: "delivered" },
    { delivery: "progress", observation: "absent", expected: "missing" },
    { delivery: "progress", observation: "delivered", expected: "delivered" },
  ] as const)(
    "uses reconciled $delivery custody with an $observation observer for finalization",
    async ({ delivery, observation, expected }) => {
      const attempt = settledAttempt(false);
      attempt.sourceReplyDeliveryState = delivery === "progress" ? undefined : delivery;
      attempt.messagingToolSentTargets = [
        {
          tool: "message",
          provider: "fixture",
          to: "source",
          sourceReplyFinal: delivery !== "progress",
        },
      ];
      attempt.didSendViaMessagingTool = true;
      const input = finalizationInput(attempt);
      if (observation !== "absent") {
        input.terminalBase.runParams.resolveReplyDelivery = vi.fn(async () => observation);
      }
      const reply = finalizationReply("answered", "The final answer.");
      backendMocks.finalize.mockResolvedValueOnce({
        ...reply,
        result: { ...reply.result, usage: reply.result.assistant.usage },
      });

      const result = await finalize(input);

      expect(backendMocks.finalize).toHaveBeenCalledTimes(expected === "missing" ? 1 : 0);
      expect(result.finalizationOutcome).toBe(
        expected === "missing" ? "answered" : "not-attempted",
      );
      expect(result.prepared.replyDeliveryState).toBe(expected);
      if (expected !== "missing") {
        expect(result.attempt).toBe(attempt);
      }
    },
  );

  it("preserves classified stream failure after commentary when finalization stays empty", async () => {
    const commentary = "I am saving the note.";
    const base = providerFailure({ assistantTexts: [commentary] });
    const toolAssistant = base.messagesSnapshot[1];
    if (toolAssistant?.role !== "assistant" || !base.currentAttemptCompletedAssistant) {
      throw new Error("Missing assistant fixture");
    }
    toolAssistant.content.unshift({ type: "text", text: commentary });
    base.currentAttemptCompletedAssistant.errorMessage = "Stream ended without finish_reason";
    base.terminal = {
      kind: "failed",
      source: "prompt",
      error: new Error("Stream ended without finish_reason"),
    };
    const attempt = projectFailure(base);
    expect(attempt.settledTurnFinalizationContext).toBeDefined();
    backendMocks.finalize.mockResolvedValue(finalizationReply("empty"));
    const input = finalizationInput(attempt);
    input.terminalBase.runParams.trigger = "user";
    input.finalization.modelApi = "openai-completions";

    const result = await finalize(input);

    expect(result.finalizationOutcome).toBe("failed");
    expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
    expect(backendMocks.finalize).toHaveBeenCalledTimes(2);
    expectPayload(result, { text: "LLM request timed out.", isError: true });
  });

  it("preserves the command failure when summary recovery stays empty", async () => {
    const attempt = settledAttempt();
    attempt.terminal = { kind: "ok" };
    attempt.lastToolError = { toolName: "exec", error: "Command exited with code 127" };
    backendMocks.finalize.mockResolvedValue(finalizationReply("empty"));

    const result = await finalize(finalizationInput(attempt));

    expect(result.finalizationOutcome).toBe("failed");
    expect(result.attempt).toBe(attempt);
    expectPayload(result, { text: expect.stringContaining("failed"), isError: true });
    expect(transcriptMocks.append).not.toHaveBeenCalled();
  });

  it("preserves runtime context and model selection through isolated finalization", async () => {
    const runtimeModelSelection = { provider: "openai", model: "native-selected-model" };
    const runtimeContext = {
      agentHarnessId: "codex",
      runtimeModelSelection,
      contextTokens: 1_000_000,
      contextTokensSource: "runtime" as const,
    };
    const attempt = { ...settledAttempt(), ...runtimeContext };
    const input = finalizationInput(attempt);
    input.terminalBase.outerContextTokenMeta = { contextTokens: 272_000 };
    input.finalization.preparedAttempt.agentHarnessId = "codex";
    input.finalization.preparedAttempt.runtimePlan = {
      resolvedRef: { provider: "openai", modelId: "gpt-5.6-luna" },
      auth: { credentialSource: { kind: "profile" } },
    } as never;
    const finalAssistant = textAssistant("The exec tool failed: post-processing error.", {
      provider: "host-finalizer",
      model: "summary-model",
    });
    backendMocks.finalize.mockResolvedValueOnce(
      finalizationReply("answered", "The exec tool failed: post-processing error.", {
        assistant: finalAssistant,
        usage: finalAssistant.usage,
        diagnosticTrace: { traceId: "trace-final", spanId: "span-final" },
      }),
    );

    const result = await finalize(input);

    expect(result.attempt).toMatchObject({
      ...runtimeContext,
      modelAttempt: {
        provider: "openai",
        model: "gpt-5.6-luna",
        credentialSource: { kind: "profile" },
      },
    });
    expect(result.prepared.agentMeta).toMatchObject({
      ...runtimeContext,
      provider: "host-finalizer",
      model: "summary-model",
      credentialSource: { kind: "profile" },
    });
  });

  it("retries empty finalization with fresh controls and retires prior timeout and Stop callbacks", async () => {
    vi.useFakeTimers();
    const attempt = settledAttempt();
    const input = finalizationInput(attempt);
    const factory = vi.mocked(input.finalization.createAttemptControls);
    const { close, ...retiredControls } = factory({ admittedRunContext: getContext() });
    close();
    factory.mockClear();
    Object.assign(input.finalization.preparedAttempt, retiredControls, {
      abortSignal: AbortSignal.abort(new Error("original attempt timed out")),
    });
    let firstAttempt: EmbeddedRunAttemptParams;
    backendMocks.finalize
      .mockImplementationOnce(async (params: EmbeddedRunAttemptParams) => {
        firstAttempt = params;
        expect(params.abortSignal?.aborted).toBe(false);
        expect(params.onAttemptAbort).not.toBe(retiredControls.onAttemptAbort);
        expect(params.onAttemptTimeout).not.toBe(retiredControls.onAttemptTimeout);
        expect(params.onAttemptDeadlineChanged).not.toBe(retiredControls.onAttemptDeadlineChanged);
        params.onAttemptTimeout?.(new Error("first finalizer timed out while settling"));
        return finalizationReply("empty");
      })
      .mockImplementationOnce(async (params: EmbeddedRunAttemptParams) => {
        expect(params.onAttemptAbort).not.toBe(firstAttempt.onAttemptAbort);
        expect(params.onAttemptTimeout).not.toBe(firstAttempt.onAttemptTimeout);
        expect(params.onAttemptDeadlineChanged).not.toBe(firstAttempt.onAttemptDeadlineChanged);
        firstAttempt.onAttemptAbort?.();
        firstAttempt.onAttemptTimeout?.(new Error("late timeout"));
        firstAttempt.onAttemptDeadlineChanged?.({ kind: "bounded", deadlineAtMs: Date.now() });
        await vi.advanceTimersByTimeAsync(EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS + 1);
        expect(params.abortSignal?.aborted).toBe(false);
        return finalizationReply("answered", "The command completed successfully.");
      });

    const result = await finalize(input);

    expect(factory).toHaveBeenCalledTimes(2);
    expect(result.finalizationOutcome).toBe("answered");
    expectPayload(result, { text: "The command completed successfully." });
    expect(result.prepared.agentMeta).toMatchObject({ assistantTurns: 3 });
    for (const controls of factory.mock.results) {
      if (controls.type === "return") {
        controls.value.onAttemptAbort();
        controls.value.onAttemptTimeout(new Error("late timeout after finalization"));
      }
    }
    await vi.advanceTimersByTimeAsync(EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS + 1);
    expect(input.finalization.abortSignal.aborted).toBe(false);
  });

  it.each([
    { name: "successful tools", failed: false },
    { name: "failed tool", failed: true },
  ])("preserves tool totals through tool-free finalization ($name)", async ({ failed }) => {
    const attempt = settledAttempt(failed);
    const input = finalizationInput(attempt);
    const { usageAccumulator } = input.terminalBase;
    mergeAttemptToolSummaryIntoAccumulator(usageAccumulator, { calls: 1, tools: ["glob"] });
    mergeAttemptToolSummaryIntoAccumulator(usageAccumulator, buildTraceToolSummary(attempt));
    const expected = {
      calls: 3,
      tools: ["glob", "read", "exec"],
      failures: Number(failed),
      ...(failed ? { unresolvedError: { toolName: "exec" } } : {}),
    };
    backendMocks.finalize.mockResolvedValueOnce(finalizationReply("answered", "Done."));

    const result = await finalize(input);

    expect(backendMocks.finalize).toHaveBeenCalledTimes(1);
    expect(backendMocks.finalize.mock.calls[0]?.[0]).toMatchObject({ disableTools: true });
    expect(result.finalizationOutcome).toBe("answered");
    expect(result.prepared.runToolSummary).toStrictEqual(expected);
    expect(usageAccumulator.toolSummary?.calls).toBe(expected.calls);
  });

  it("normalizes an unlimited budget when the finalizer publishes no deadline", async () => {
    const input = finalizationInput();
    input.finalization.preparedAttempt.timeoutMs = 0;
    backendMocks.finalize.mockResolvedValueOnce(finalizationReply("answered", "Done."));

    const result = await finalize(input);

    expect(input.finalization.createAttemptControls).toHaveBeenCalledExactlyOnceWith({
      admittedRunContext: input.terminalBase.runParams.admittedRunContext,
      abortSignal: input.finalization.abortSignal,
      initialTimeoutMs: MAX_TIMER_TIMEOUT_MS,
    });
    expect(result.finalizationOutcome).toBe("answered");
  });

  it.each([
    ["success", () => settledAttempt(false), undefined, SILENT_REPLY_TOKEN],
    ["provider error", providerFailure, CONNECTION_ERROR, SILENT_REPLY_TOKEN],
    ["blank output", providerFailure, CONNECTION_ERROR, ""],
    ["failed tool", settledAttempt, "Exec failed", SILENT_REPLY_TOKEN],
  ] as const)(
    "honors the finalization silence contract: %s",
    async (_name, createAttempt, errorText, text) => {
      const silent = text === SILENT_REPLY_TOKEN;
      const attempt = createAttempt();
      const input = finalizationInput(attempt, {
        trigger: "user",
        sourceReplyDeliveryMode: "automatic",
      });
      backendMocks.finalize.mockResolvedValue(finalizationReply("empty", text));
      const result = await finalize(input);
      expect(backendMocks.finalize).toHaveBeenCalledTimes(silent ? 1 : 2);
      expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
      if (!errorText) {
        expect(result.finalizationOutcome).toBe("answered");
        expect(result.attempt.assistantTexts).toEqual([]);
        expect(result.prepared.payloadsWithToolMedia ?? []).toEqual([]);
      } else {
        expect(result.finalizationOutcome).toBe("failed");
        expect(result.attempt).toBe(attempt);
        expect(result.terminalState).toBe(input.initial.terminalState);
        expectPayload(
          result,
          ...(attempt.lastToolError
            ? [{ isError: true, text: expect.stringContaining("native context compaction failed") }]
            : []),
          { isError: true, text: expect.stringContaining(errorText) },
        );
        if (attempt.lastToolError) {
          expect(result.prepared.attemptToolSummary).toMatchObject({
            failures: 1,
            unresolvedError: { toolName: "exec" },
          });
        }
      }
      expect(transcriptMocks.append).not.toHaveBeenCalled();
    },
  );

  it("does not accept authored silence after an original timeout", async () => {
    const attempt = providerFailure();
    attempt.terminal = { kind: "timeout", phase: "prompt", source: "idle" };
    const input = finalizationInput(attempt, {
      trigger: "user",
      sourceReplyDeliveryMode: "automatic",
    });
    backendMocks.finalize.mockResolvedValue(finalizationReply("empty", SILENT_REPLY_TOKEN));

    const result = await finalize(input);

    expect(backendMocks.finalize).toHaveBeenCalledTimes(2);
    expect(result.finalizationOutcome).toBe("failed");
    expect(result.attempt).toBe(attempt);
    expect(isEmbeddedRunTerminalTimeout(result.terminalState.outcome)).toBe(true);
    expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
    expect(result.prepared.timedOutDuringPrompt).toBe(true);
    expect(transcriptMocks.append).not.toHaveBeenCalled();
  });

  it.each([
    { trigger: "user", expectation: "required" },
    { trigger: "cron", expectation: "optional" },
    { trigger: "user", expectation: "result-required" },
  ] as const)(
    "settles empty $trigger/$expectation turns without persisting a synthetic answer",
    async ({ trigger, expectation }) => {
      const attempt = settledAttempt(false);
      const emptyAssistant = textAssistant("");
      backendMocks.finalize.mockResolvedValue(
        finalizationReply("empty", undefined, {
          assistant: emptyAssistant,
          usage: emptyAssistant.usage,
        }),
      );
      const input = finalizationInput(attempt, {
        trigger,
        sourceReplyDeliveryMode: "automatic",
        terminalReplyExpectation: expectation,
      });

      const result = await finalize(input);

      expect(backendMocks.finalize).toHaveBeenCalledTimes(expectation === "optional" ? 0 : 2);
      expect(result.finalizationOutcome).toBe(
        expectation === "optional" ? "not-attempted" : "failed",
      );
      expect(result.prepared.payloadsWithToolMedia ?? []).toEqual([]);
      expect(transcriptMocks.append).not.toHaveBeenCalled();
      expect(result.attempt.assistantTexts).toEqual([]);
      if (expectation === "required") {
        const terminal = await resolveEmbeddedRunTerminal(
          makeTerminalInput({
            ...result.prepared,
            attempt: result.attempt,
            attemptAssistant: result.attemptAssistant,
            terminalState: result.terminalState,
            runParams: input.terminalBase.runParams,
            settledTurnFinalizationOutcome: result.finalizationOutcome,
            replayState: { hadPotentialSideEffects: true, replayInvalid: false },
          }),
        );
        assert(terminal.action === "complete", "Expected completed failure");
        expect(getReplyPayloadMetadata(terminal.result.payloads?.[0] ?? {})).toMatchObject({
          assistantTranscriptOwned: true,
        });
      }
    },
  );

  it("closes failed finalizer controls while retaining the original failure", async () => {
    vi.useFakeTimers();
    const attempt = settledAttempt();
    const input = finalizationInput(attempt);
    backendMocks.finalize.mockImplementationOnce(async (params: EmbeddedRunAttemptParams) => {
      params.onAttemptTimeout?.(new Error("finalizer timeout"));
      throw new Error("finalizer failed");
    });

    const result = await finalize(input);
    await vi.advanceTimersByTimeAsync(EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS + 1);

    expect(input.finalization.abortSignal.aborted).toBe(false);
    expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
    expect(backendMocks.finalize).toHaveBeenCalledOnce();
    expect(result.finalizationOutcome).toBe("failed");
    expect(result.attempt).toBe(attempt);
    expectPayload(
      result,
      { text: expect.stringContaining("native context compaction failed"), isError: true },
      { text: expect.stringContaining("Exec failed"), isError: true },
    );
    expect(result.prepared.failureSignal).toEqual({
      kind: "execution_denied",
      source: "tool",
      toolName: "exec",
      code: "SYSTEM_RUN_DENIED",
      message: "post-processing error",
      fatalForCron: true,
    });
    expect(result.attempt.assistantTexts).toEqual([]);
  });

  it.each(["failed", "stop", "length"] as const)(
    "does not replace %s terminal ownership when cancellation arrives during delivery observation",
    async (source) => {
      const input = finalizationInput(source === "failed" ? undefined : cutOffAttempt(source));
      const controller = new AbortController();
      input.finalization.abortSignal = AbortSignal.any([
        input.finalization.abortSignal,
        controller.signal,
      ]);
      let observations = 0;
      input.terminalBase.runParams.resolveReplyDelivery = async () => {
        if (++observations === 2) {
          controller.abort(new Error("cancelled before acceptance"));
        }
        return "missing";
      };
      const text = "The completed tools produced a result.";
      backendMocks.finalize.mockResolvedValueOnce(finalizationReply("answered", text));
      await expect(finalize(input)).rejects.toThrow();
      expect(observations).toBe(2);
      expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
    },
  );

  it.each(["outer", "Stop"])(
    "preserves %s cancellation during finalization without a fallback",
    async (source) => {
      const attempt = settledAttempt();
      const input = finalizationInput(attempt);
      const controller = new AbortController();
      input.finalization.abortSignal = AbortSignal.any([
        input.finalization.abortSignal,
        controller.signal,
      ]);
      backendMocks.finalize.mockImplementationOnce(async (params: EmbeddedRunAttemptParams) => {
        if (source === "outer") {
          controller.abort(new Error("cancelled by user"));
        } else {
          params.onAttemptAbort?.();
        }
        params.abortSignal?.throwIfAborted();
        throw new Error("finalizer cancellation did not propagate");
      });

      const result = await finalize(input);

      expect(backendMocks.finalize).toHaveBeenCalledOnce();
      expect(input.finalization.abortSignal.aborted).toBe(true);
      expect(input.terminalBase.runParams.onAttemptTerminalReplaced).not.toHaveBeenCalled();
      expect(result.finalizationOutcome).toBe("failed");
      expect(result.attempt).toBe(attempt);
      expect(result.prepared.payloadsWithToolMedia?.[0]).toMatchObject({ isError: true });
      expect(transcriptMocks.append).not.toHaveBeenCalled();
    },
  );
});

it.each(["pending", "missing"] as const)(
  "carries %s custody through media preparation and terminal resolution",
  async (observation) => {
    const assistant = textAssistant();
    const attempt = makeAttempt({
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
      sourceReplyDeliveryState: "missing",
      toolMediaUrls: ["/tmp/current.pdf"],
      messagingToolSourceReplyPayloads: [
        { text: "Earlier committed reply.", sourceReplyFinal: true },
      ],
      answerSegments: [
        {
          textEnd: 0,
          messageEnd: 1,
          finalMessageStart: 1,
          lastAssistant: textAssistant(),
          sourceReplyDeliveryState: "delivered",
        },
      ],
    });
    const input = finalizationInput(attempt, {
      trigger: "user",
      sourceReplyDeliveryMode: "automatic",
      resolveReplyDelivery: async () => observation,
    });
    const carry = createPendingToolMediaCarry();
    carry.capture({ toolMediaUrls: ["/tmp/carried-current.pdf"] });
    input.terminalBase.mergeToolMedia = carry.merge;
    const finalizer = vi.spyOn(input.finalization.harness, "finalizeSettledTurn");
    const settled = await finalize(input);
    expect(finalizer).not.toHaveBeenCalled();
    expect(settled.finalizationOutcome).toBe("not-attempted");
    const resolved = await resolveEmbeddedRunTerminal(
      makeTerminalInput({
        runParams: input.terminalBase.runParams,
        attempt,
        prepared: settled.prepared,
        terminalState: settled.terminalState,
        settledTurnFinalizationOutcome: settled.finalizationOutcome,
      }),
    );
    if (resolved.action !== "complete") {
      throw new Error("Expected terminal completion");
    }
    const payloads = resolved.result.payloads ?? [];
    expect(payloads[0]?.text).toBe("Earlier committed reply.");
    expect(getReplyPayloadMetadata(payloads[0]!)).toHaveProperty("sourceReplyTranscriptMirror");
    if (observation === "pending") {
      expect(payloads).toEqual([expect.objectContaining({ text: "Earlier committed reply." })]);
      expect(payloads[0]?.mediaUrls).toBeUndefined();
      expect(resolved.result.sourceReplyDeliveryState).toBe("pending");
      input.terminalBase.runParams.resolveReplyDelivery = async () => "missing";
      const released = await finalize(input);
      expect(released.prepared.payloadsWithToolMedia?.flatMap((p) => p.mediaUrls ?? [])).toEqual(
        expect.arrayContaining(["/tmp/current.pdf", "/tmp/carried-current.pdf"]),
      );
    } else {
      expect(payloads.flatMap((p) => p.mediaUrls ?? [])).toEqual(
        expect.arrayContaining(["/tmp/current.pdf", "/tmp/carried-current.pdf"]),
      );
    }
  },
);
it("preserves a tool-authored source projection and its owned media while custody is pending", async () => {
  const assistant = textAssistant(undefined, {
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: "reply-tool", name: "report", arguments: {} }],
  });
  const attempt = makeAttempt({
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
    sourceReplyDeliveryState: "missing",
    toolMediaUrls: ["/tmp/unselected.pdf"],
    messagingToolSourceReplyPayloads: [
      {
        text: "Committed tool reply.",
        mediaUrls: ["/tmp/committed.pdf"],
        sourceReplyFinal: true,
        toolAuthored: true,
        toolAuthoredForToolCallId: "reply-tool",
      },
    ],
  });
  const settled = await finalize(
    finalizationInput(attempt, { resolveReplyDelivery: async () => "pending" }),
  );
  expect(settled.prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Committed tool reply.", mediaUrls: ["/tmp/committed.pdf"] }),
  ]);
  expect(getReplyPayloadMetadata(settled.prepared.payloadsWithToolMedia![0]!)).toMatchObject({
    deliverDespiteSourceReplySuppression: true,
    sourceReplyTranscriptMirror: { text: "Committed tool reply." },
  });
});
it("preserves a preceding input's answer while current delivery remains pending", async () => {
  const current = textAssistant("Current answer.");
  const attempt = makeAttempt({
    lastAssistant: current,
    currentAttemptAssistant: current,
    currentAttemptCompletedAssistant: current,
    sourceReplyDeliveryState: "missing",
    assistantTexts: ["Earlier answer.", "Current answer."],
    answerSegments: [
      {
        textEnd: 1,
        messageEnd: 1,
        finalMessageStart: 1,
        lastAssistant: textAssistant("Earlier answer."),
        sourceReplyDeliveryState: "missing",
      },
    ],
  });
  const settled = await finalize(
    finalizationInput(attempt, {
      sourceReplyDeliveryMode: "automatic",
      resolveReplyDelivery: async () => "pending",
    }),
  );
  expect(settled.prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Earlier answer." }),
  ]);
  expect(getReplyPayloadMetadata(settled.prepared.payloadsWithToolMedia![0]!)).toMatchObject({
    precedingInputAnswer: true,
  });
});
function steeredAttempt(currentText?: string) {
  const earlier = textAssistant("Earlier answer.");
  const toolCall = callAssistant(["tool-exec", "exec"]);
  const toolResult = makeTextToolResult("tool-exec", "exec", "done", false, 3);
  const current = currentText
    ? textAssistant(currentText)
    : textAssistant(undefined, {
        content: [
          { type: "thinking", thinking: "Internal reasoning.", thinkingSignature: "sig-1" },
        ],
      });
  return makeAttempt({
    lastAssistant: current,
    currentAttemptAssistant: current,
    currentAttemptCompletedAssistant: current,
    assistantTexts: currentText ? ["Earlier answer.", currentText] : ["Earlier answer."],
    answerSegments: [
      {
        textEnd: 1,
        messageEnd: 1,
        finalMessageStart: 1,
        lastAssistant: earlier,
        sourceReplyDeliveryState: "missing",
      },
    ],
    messagesSnapshot: [
      { role: "user", content: "First question", timestamp: 1 },
      earlier,
      { role: "user", content: "Steered follow-up", timestamp: 2 },
      toolCall,
      toolResult,
      current,
    ],
    toolMetas: [{ toolName: "exec", isError: false, replaySafe: false }],
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
    currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    sourceReplyDeliveryState: "missing",
  });
}

it("finalizes an unanswered steered follow-up after settled tools while preserving the earlier answer", async () => {
  backendMocks.finalize.mockResolvedValueOnce(
    finalizationReply("answered", "Steered follow-up answer."),
  );
  const attempt = steeredAttempt();
  const settled = await finalize(finalizationInput(attempt));
  expect(backendMocks.finalize).toHaveBeenCalledTimes(1);
  expect(backendMocks.finalize.mock.calls[0]?.[0]).toMatchObject({ disableTools: true });
  expect(settled.finalizationOutcome).toBe("answered");
  expect(settled.prepared.payloadsWithToolMedia).toEqual([
    expect.objectContaining({ text: "Earlier answer." }),
    expect.objectContaining({ text: "Steered follow-up answer." }),
  ]);
  expect(getReplyPayloadMetadata(settled.prepared.payloadsWithToolMedia![0]!)).toMatchObject({
    precedingInputAnswer: true,
  });
  expect(
    getReplyPayloadMetadata(settled.prepared.payloadsWithToolMedia![0]!)
      ?.deliverDespiteSourceReplySuppression,
  ).toBeUndefined();
  expect(getReplyPayloadMetadata(settled.prepared.payloadsWithToolMedia![1]!)).toMatchObject({
    deliverDespiteSourceReplySuppression: true,
  });
});
it.each([
  ["current-input answer", "Current answer.", ["Earlier answer.", "Current answer."]],
  ["intentional NO_REPLY", SILENT_REPLY_TOKEN, ["Earlier answer."]],
] as const)(
  "skips finalization when a steered follow-up already has %s",
  async (_label, currentText, expectedTexts) => {
    const settled = await finalize(finalizationInput(steeredAttempt(currentText)));
    expect(backendMocks.finalize).not.toHaveBeenCalled();
    expect(settled.finalizationOutcome).toBe("not-attempted");
    const payloads = settled.prepared.payloadsWithToolMedia;
    expect(payloads?.map((payload) => payload.text)).toEqual(expectedTexts);
    expect(getReplyPayloadMetadata(payloads![0]!)).toMatchObject({ precedingInputAnswer: true });
    for (const payload of payloads ?? []) {
      expect(
        getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression,
      ).toBeUndefined();
    }
  },
);
it.each([
  ["required", "missing", "phased"],
  ["result-required", "missing", "empty"],
  ["result-required", "pending-during-recovery", "plain"],
] as const)(
  "settles %s/%s/%s followed by NO_REPLY without replaying tools",
  async (expectation, delivery, variant) => {
    const batch = settledBatch(["send", "message"]);
    const signedText = (text: string, id: string, phase: string) => ({
      type: "text" as const,
      text,
      textSignature: JSON.stringify({ v: 1, id, phase }),
    });
    const earlierText = "## Result\n\n- **Saved** the note.";
    const earlier = textAssistant(undefined, {
      stopReason: "toolUse",
      content: [signedText(earlierText, "earlier-answer", "final_answer")],
    });
    const assistant = textAssistant(undefined, {
      content:
        variant === "empty"
          ? []
          : variant === "phased"
            ? [
                signedText("Nothing else to add.", "progress", "commentary"),
                signedText(SILENT_REPLY_TOKEN, "silent-answer", "final_answer"),
              ]
            : [{ type: "text", text: SILENT_REPLY_TOKEN }],
    });
    const messages = [
      {
        role: "user" as const,
        content: "Save the note and confirm when it is saved.",
        timestamp: 0,
      },
      ...batch.messagesSnapshot,
      ...(variant === "empty" ? [] : [earlier]),
      assistant,
    ];
    const attempt = makeAttempt({
      ...batch,
      sessionIdUsed: "session-settled",
      sourceReplyDeliveryState: "missing",
      messagesSnapshot: messages,
      replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      currentAttemptReplayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      toolMetas: [{ toolName: "message", meta: "send", replaySafe: false }],
      assistantTexts: variant === "empty" ? [] : [earlierText, SILENT_REPLY_TOKEN],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
      settledTurnFinalizationContext: {
        source: "openclaw-transcript",
        messages: Object.freeze([...messages]),
      },
    });
    let observations = 0;
    const input = finalizationInput(attempt, {
      trigger: "user",
      terminalReplyExpectation: expectation,
      allowEmptyAssistantReplyAsSilent: true,
      resolveReplyDelivery: async () =>
        delivery === "pending-during-recovery" && ++observations > 1 ? "pending" : "missing",
    });
    const runAttempt = vi.spyOn(input.finalization.harness, "runAttempt");
    backendMocks.finalize.mockResolvedValueOnce(
      finalizationReply("answered", "The note is saved."),
    );
    const { finalizationOutcome, prepared } = await finalize(input);
    const shouldFinalize = expectation === "result-required";
    expect(backendMocks.finalize).toHaveBeenCalledTimes(shouldFinalize ? 1 : 0);
    expect(finalizationOutcome).toBe(shouldFinalize ? "answered" : "not-attempted");
    expect(runAttempt).not.toHaveBeenCalled();
    expect(transcriptMocks.append).not.toHaveBeenCalled();
    if (shouldFinalize) {
      expect(backendMocks.finalize.mock.calls[0]?.[0]).toMatchObject({
        operation: "settled-tool-finalization",
        disableTools: true,
        skipPreparedUserTurnMessage: true,
        suppressNextUserMessagePersistence: true,
      });
      const pending = delivery === "pending-during-recovery";
      expect(prepared.payloadsWithToolMedia).toEqual(
        pending ? [] : [expect.objectContaining({ text: "The note is saved." })],
      );
      expect(prepared.replyDeliveryState).toBe(pending ? "pending" : "missing");
    } else {
      expect(prepared.payloadsWithToolMedia).toEqual([]);
    }
  },
);
