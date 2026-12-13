import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../../../auto-reply/reply-payload.js";
import { buildEmbeddedRunContext } from "../../../auto-reply/reply/agent-runner-utils.js";
import { createTestFollowupRun } from "../../../auto-reply/reply/agent-runner.test-fixtures.js";
import { SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import { classifyAgentExecResult } from "../../../commands/agent-exec-result.js";
import { resolveCronPayloadOutcome } from "../../../cron/isolated-agent/helpers.js";
import {
  emitTrustedDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../../../infra/diagnostic-events.js";
import { decodePostgresError } from "../../../infra/postgres-sync/protocol.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import {
  startSessionTurnHealth,
  stopSessionTurnHealth,
  readSessionTurnHealth,
} from "../../../logging/session-turn-health.js";
import { SKILL_READ_CHANGED_MESSAGE } from "../../../skills/skill-read-error.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { createMediaGenerationOperation } from "../../media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../../media-generation-activity.test-support.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { transformTransportMessages } from "../../transport-message-transform.js";
import { normalizeAssistantReplayContent } from "../replay-history.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "../result-fallback-classifier.js";
import { captureAgentTerminalSnapshot } from "./attempt-terminal-snapshot.js";
import {
  markEmbeddedRunAuthProfileSuccess,
  reportEmbeddedRunSuccessfulAuthBinding,
} from "./auth-profile-success.js";
import { TRUNCATED_REPLY_NOTICE_TEXT } from "./incomplete-turn-resolution.js";
import { toolAssistant } from "./settled-turn-fixtures.test-support.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  textAssistant,
  assistantAttempt,
  expectComplete,
  emptyAssistant,
  makeTerminalInput,
  resolveTerminal,
} from "./terminal-resolution.test-support.js";

vi.mock("./auth-profile-success.js", () => ({
  markEmbeddedRunAuthProfileSuccess: vi.fn(),
  reportEmbeddedRunSuccessfulAuthBinding: vi.fn(),
}));

const REASONING_ONLY_RETRY_INSTRUCTION =
  "Your turn ended without a final reply. Continue from the current conversation and answer the user's request now. Do not repeat completed actions or restart the task. Do not restate your reasoning.";

function reasoningAssistant(id: string, thinking: string) {
  const thinkingSignature = JSON.stringify({ id, type: "reasoning" });
  return buildEmbeddedRunnerAssistant({
    content: [{ type: "thinking", thinking, thinkingSignature }],
  });
}

function replaySafeTextInput(text: string) {
  return {
    assistant: textAssistant(text),
    attemptOverrides: {
      assistantTexts: [text],
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    },
    finalAssistantRawText: text,
  };
}

describe("terminal resolution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetGeneratedMediaTaskActivityForTests();
  });

  it.each(["", "NO_REPLY", "I explained the read failure."])(
    "keeps skill refresh recovery without overriding an authored answer (%j)",
    async (text) => {
      const assistant = textAssistant(text);
      const batch = toolAssistant(["skill-read", "read"]);
      const input = makeTerminalInput({
        assistant,
        attemptOverrides: {
          assistantTexts: text ? [text] : [],
          currentAttemptCompletedAssistant: assistant,
          lastToolError: { toolName: "read", error: SKILL_READ_CHANGED_MESSAGE },
          toolMetas: [{ toolName: "read", isError: true, replaySafe: true }],
          itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
          messagesSnapshot: [
            batch,
            makeTextToolResult("skill-read", "read", SKILL_READ_CHANGED_MESSAGE, true, 1),
            assistant,
          ],
          replayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
          currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
        },
      });
      input.prepared = await prepareAttempt({
        attempt: input.attempt,
        currentAttemptCompletedAssistant: assistant,
        runParams: input.runParams,
        terminalState: input.terminalState,
      });
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
      if (!text) {
        expect(resolved.result.payloads?.[0]).toMatchObject({
          text: `⚠️ ${SKILL_READ_CHANGED_MESSAGE}`,
          isError: true,
        });
        expect(resolved.result.meta.error?.fallbackSafe).toBe(false);
      } else if (text === "NO_REPLY") {
        expect(resolved.result.payloads ?? []).toEqual([]);
      } else {
        expect(resolved.result.payloads?.[0]?.text).toBe(text);
      }
    },
  );

  it.each([false, true])(
    "keeps one empty-answer retry and explains suppressed reasoning=%s",
    async (suppressed) => {
      const assistant = emptyAssistant({
        diagnostics: suppressed ? [{ type: "reasoning_suppressed", timestamp: 0 }] : undefined,
      });
      const input = makeTerminalInput({ assistant });
      await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
      expect(input.retryState.emptyResponseAttempts).toBe(1);
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      const text = suppressed
        ? "The model returned only reasoning and no answer. Ask again, or turn off thinking for this model on its server."
        : "No answer was returned. Ask again if you still need one.";
      expect(resolved.result.payloads?.[0]?.text).toBe(text);
      expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "surfaces prepared reasoning-disabled advice without continuation (after tools: %s)",
    async (afterTools) => {
      const assistant = emptyAssistant({
        provider: "local",
        model: "proof-model",
        stopReason: "error",
        errorCode: "reasoning_disabled",
        errorMessage:
          "local/proof-model returned only reasoning while configured reasoning: false. Set reasoning: true for this model in models.providers.local.models or choose a non-thinking model.",
        diagnostics: [{ type: "reasoning_suppressed", timestamp: 0 }],
      });
      const input = makeTerminalInput({
        assistant,
        attemptOverrides: {
          assistantTexts: [],
          replayMetadata: { hadPotentialSideEffects: afterTools, replaySafe: !afterTools },
          ...(afterTools ? { toolMetas: [{ toolName: "write" }] } : {}),
        },
      });
      input.prepared = await prepareAttempt({
        attempt: input.attempt,
        currentAttemptCompletedAssistant: assistant,
        runParams: input.runParams,
        terminalState: input.terminalState,
      });
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(resolved.result.payloads?.[0]).toMatchObject({
        text:
          assistant.errorMessage +
          (afterTools
            ? " Note: some tool actions may have already been executed — please verify before retrying."
            : ""),
        isStatusNotice: true,
      });
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    },
  );

  const finalPresentation: NonNullable<ReplyPayload["presentation"]> = {
    title: "Result summary",
    blocks: [{ type: "text", text: "Three checks passed." }],
  };

  it.each([false, true])(
    "preserves final payload media and metadata when presentation is enabled=%s",
    async (enabled) => {
      const text = "All checks passed. Report attached.";
      const first = { text: "The checks are complete." };
      const last = setReplyPayloadMetadata(
        { text, mediaUrls: ["https://example.invalid/report.pdf"], replyToId: "source-message" },
        { assistantMessageIndex: 4, assistantTranscriptOwned: true, replyToIdExplicit: true },
      );
      const notice = setReplyPayloadMetadata({ text: "Host status" }, { hostNotice: true });
      const resolved = await resolveTerminal({
        assistant: textAssistant(text),
        attemptOverrides: { finalPresentation: enabled ? finalPresentation : undefined },
        payloadsWithToolMedia: [first, last, notice],
      });

      expectComplete(resolved);
      expect(resolved.result.payloads).toEqual([
        first,
        { ...last, ...(enabled ? { presentation: finalPresentation } : {}) },
        notice,
      ]);
      expect(resolved.result.payloads?.[0]).toBe(first);
      expect(resolved.result.payloads?.[2]).toBe(notice);
      const delivered = resolved.result.payloads?.[1];
      if (!delivered) {
        throw new Error("Expected the ordinary final payload");
      }
      expect(getReplyPayloadMetadata(delivered)).toEqual({
        assistantMessageIndex: 4,
        assistantTranscriptOwned: true,
        replyToIdExplicit: true,
      });
      expect(last).not.toHaveProperty("presentation");
      expect(resolved.result.meta.terminalReply).toEqual({ disposition: "visible", text });
    },
  );

  it.each([
    { kind: "failed", source: "prompt", error: new Error("Provider failed") },
    { kind: "aborted", source: "external" },
    { kind: "timeout", phase: "prompt", source: "runtime" },
  ] satisfies NonNullable<Parameters<typeof assistantAttempt>[1]>["terminal"][])(
    "does not attach presentation to a $kind terminal outcome",
    async (terminal) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant("Partial answer."),
        attemptOverrides: { terminal, finalPresentation },
        payloadsWithToolMedia: [{ text: "Partial answer." }],
      });
      expectComplete(resolved);
      expect(resolved.result.payloads).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ presentation: finalPresentation })]),
      );
    },
  );

  it.each([
    { yieldDetected: true },
    { didSendDeterministicApprovalPrompt: true },
    { clientToolCalls: [{ name: "client_tool", params: {} }] },
  ] satisfies NonNullable<Parameters<typeof assistantAttempt>[1]>[])(
    "keeps presentation off non-ordinary terminal completion %j",
    async (attemptOverrides) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant("Waiting for the next step."),
        attemptOverrides: { ...attemptOverrides, finalPresentation },
        payloadsWithToolMedia: [{ text: "Waiting for the next step." }],
      });
      expectComplete(resolved);
      expect(resolved.result.payloads).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ presentation: finalPresentation })]),
      );
    },
  );

  it.each(["", SILENT_REPLY_TOKEN])(
    "does not turn absent or silent final text %j into presentation output",
    async (text) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant(text),
        attemptOverrides: { finalPresentation },
        runParams: { terminalReplyExpectation: "optional" },
      });
      expectComplete(resolved);
      expect(resolved.result.payloads).toBeUndefined();
      expect(resolved.result.meta.terminalReply?.disposition).toBe(text ? "silent" : "empty");
    },
  );

  it.each([false, true])(
    "preserves unsent media=%s after the ordinary answer already streamed",
    async (withMedia) => {
      const text = "The streamed answer is complete.";
      const assistant = textAssistant(text);
      const mediaUrl = "https://example.invalid/report.pdf";
      const attempt = assistantAttempt(assistant, {
        assistantTexts: [text],
        finalPresentation,
        toolMediaUrls: withMedia ? [mediaUrl] : undefined,
      });
      const prepared = await prepareAttempt({
        attempt,
        currentAttemptCompletedAssistant: assistant,
        replyDeliveryState: "delivered",
        sourceReplyDeliveryState: "delivered",
      });
      expect(prepared.payloadsWithToolMedia).toEqual(
        withMedia
          ? [
              {
                mediaUrl,
                mediaUrls: [mediaUrl],
                audioAsVoice: undefined,
                trustedLocalMedia: undefined,
              },
            ]
          : [],
      );

      const resolved = await resolveTerminal({ attempt, prepared });
      expectComplete(resolved);
      expect(resolved.result.payloads).toEqual([
        ...(prepared.payloadsWithToolMedia ?? []),
        { presentation: finalPresentation },
      ]);
      if (withMedia) {
        expect(resolved.result.payloads?.[0]).toBe(prepared.payloadsWithToolMedia?.[0]);
      }
      expect(resolved.result.meta.terminalReply).toEqual({ disposition: "visible", text });
    },
  );

  it.each(
    ["message-tool", "message-tool-only", "pending", "missing"].flatMap((delivery) =>
      [false, true].map((withMedia) => ({ delivery, withMedia })),
    ),
  )(
    "does not synthesize a presentation residual for $delivery delivery with media=$withMedia",
    async ({ delivery, withMedia }) => {
      const payloads = withMedia ? [{ mediaUrls: ["https://example.invalid/report.pdf"] }] : [];
      const resolved = await resolveTerminal({
        assistant: textAssistant("An answer exists."),
        attemptOverrides: {
          finalPresentation,
          ...(delivery === "message-tool" ? { didDeliverSourceReplyViaMessageTool: true } : {}),
        },
        replyDeliveryState: delivery === "missing" ? "missing" : "delivered",
        payloadsWithToolMedia: payloads,
        sourceReplyDeliveryState: delivery === "pending" ? "pending" : "delivered",
        runParams: {
          ...(delivery === "message-tool-only"
            ? { sourceReplyDeliveryMode: "message_tool_only" }
            : {}),
          terminalReplyExpectation: "optional",
        },
      });
      expectComplete(resolved);
      expect(resolved.result.payloads ?? []).toEqual(payloads);
    },
  );

  it.each([
    { text: "Existing presentation", presentation: { blocks: [{ type: "text", text: "Owned" }] } },
    { text: "Approval", channelData: { execApproval: { id: "approval-1" } } },
    { text: "Legacy interaction", interactive: { blocks: [{ type: "text", text: "Owned" }] } },
    { text: "Side answer", btw: { question: "Side question?" } },
    { text: "Commentary", isCommentary: true },
    { mediaUrls: ["https://example.invalid/tool-output.png"], presentation: finalPresentation },
    { mediaUrls: ["https://example.invalid/tool-output.png"], isError: true },
    setReplyPayloadMetadata(
      { mediaUrls: ["https://example.invalid/tool-output.png"] },
      { deliverDespiteSourceReplySuppression: true },
    ),
    setReplyPayloadMetadata({ text: "Earlier input" }, { precedingInputAnswer: true }),
    setReplyPayloadMetadata(
      { text: "Explicit tool reply" },
      { sourceReplyTranscriptMirror: { sessionKey: "agent:main:test" } },
    ),
  ] satisfies ReplyPayload[])(
    "does not retarget a protected or non-text payload %j",
    async (payload) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant("The ordinary answer."),
        attemptOverrides: { finalPresentation },
        payloadsWithToolMedia: [payload],
        replyDeliveryState: "delivered",
      });
      expectComplete(resolved);
      expect(resolved.result.payloads).toEqual([payload]);
      expect(resolved.result.payloads?.[0]).toBe(payload);
    },
  );

  it("does not move presentation to earlier text when the final payload is already structured", async () => {
    const payloads: ReplyPayload[] = [
      { text: "Earlier text." },
      { text: "Final answer.", presentation: { blocks: [{ type: "text", text: "Owned" }] } },
    ];
    const resolved = await resolveTerminal({
      assistant: textAssistant("Final answer."),
      attemptOverrides: { finalPresentation },
      payloadsWithToolMedia: payloads,
    });
    expectComplete(resolved);
    expect(resolved.result.payloads).toEqual(payloads);
  });
  it.each(["failed", "recovered", "cancelled"] as const)(
    "retains observations only for the selected failed attempt (%s)",
    async (selection) => {
      const failed = selection === "failed";
      const assistant = failed
        ? emptyAssistant({ stopReason: "error", errorMessage: "synthetic failure" })
        : textAssistant("Recovered answer");
      const agentTerminal = captureAgentTerminalSnapshot({
        terminalMessage: assistant,
        reachedPromptBoundary: true,
        success: !failed,
        hasHookError: failed,
      });
      const resolved = await resolveTerminal({
        assistant,
        finalAssistantRawText: failed ? "" : "Recovered answer",
        finalAssistantVisibleText: failed ? "" : "Recovered answer",
        payloadsWithToolMedia: failed ? [] : [{ text: "Recovered answer" }],
        attemptOverrides: {
          agentTerminal,
          terminal: failed
            ? { kind: "failed", source: "prompt", error: new Error("synthetic failure") }
            : selection === "cancelled"
              ? { kind: "aborted", source: "external" }
              : { kind: "ok" },
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        },
      });
      expectComplete(resolved);
      expect(resolved.result.meta.agentTerminal).toBe(failed ? agentTerminal : undefined);
    },
  );

  it("counts a resolved turn without a stop reason as an error but excludes an external abort", async () => {
    startSessionTurnHealth();
    try {
      for (const aborted of [true, false]) {
        const text = "Partial answer";
        const input = makeTerminalInput({
          assistant: textAssistant(text),
          attemptOverrides: {
            terminal: aborted ? { kind: "aborted", source: "external" } : { kind: "ok" },
          },
          finalAssistantVisibleText: text,
          payloadsWithToolMedia: [{ text }],
          runParams: { runId: aborted ? "aborted-health" : "missing-stop-health" },
        });
        input.attemptAssistant = undefined;
        const resolved = await resolveEmbeddedRunTerminal(input);
        expectComplete(resolved);
        expect(resolved.result.meta.error).toBeUndefined();
        expect(resolved.result.meta.aborted).toBe(aborted);
        if (!aborted) {
          expect(resolved.result.meta.stopReason).toBeUndefined();
        }
        expect(readSessionTurnHealth()).toEqual({
          turnErrors: aborted ? 0 : 1,
          replyLatency: { p95Ms: null, sampleCount: 0 },
        });
      }
    } finally {
      stopSessionTurnHealth();
    }
  });

  it.each(["compaction pause", "abort with stream error"] as const)(
    "excludes a terminal %s from both chat latency and errors",
    async (kind) => {
      using cleanup = new DisposableStack();
      startSessionTurnHealth();
      cleanup.defer(stopSessionTurnHealth);
      const paused = kind === "compaction pause";
      const runId = paused ? "pause" : "abort-with-stream-error";
      const resolved = await resolveTerminal({
        assistant: paused
          ? textAssistant("partial")
          : emptyAssistant({ stopReason: "error", errorMessage: "stream ended" }),
        attemptOverrides: {
          terminal: paused
            ? { kind: "timeout", phase: "compaction", source: "observation" }
            : {
                kind: "aborted",
                source: "runtime",
                failure: { source: "prompt", error: new Error("stream ended") },
              },
        },
        payloadsWithToolMedia: paused ? [{ text: "partial" }] : [],
        runParams: { runId, trigger: "user" },
      });
      expectComplete(resolved);
      expect(resolved.result.meta).toMatchObject(
        paused
          ? { livenessState: "paused", terminalReply: { disposition: "visible" } }
          : { aborted: true, error: expect.anything() },
      );
      expect(readSessionTurnHealth()).toEqual({
        turnErrors: 0,
        replyLatency: { p95Ms: null, sampleCount: 0 },
      });
    },
  );

  it("keeps a harness error when the same embedded run ends in an external abort", async () => {
    using cleanup = new DisposableStack();
    startSessionTurnHealth();
    cleanup.defer(stopSessionTurnHealth);
    const runId = "failed-before-abort";
    emitTrustedDiagnosticEvent({
      type: "harness.run.error",
      runId,
      harnessId: "embedded",
      phase: "send",
      errorCategory: "other",
      durationMs: 2,
    });
    await waitForDiagnosticEventsDrained();
    expect(readSessionTurnHealth().turnErrors).toBe(1);
    const resolved = await resolveTerminal({
      assistant: textAssistant("partial"),
      attemptOverrides: { terminal: { kind: "aborted", source: "external" } },
      runParams: { runId },
    });
    expectComplete(resolved);
    expect(resolved.result.meta.aborted).toBe(true);
    expect(readSessionTurnHealth()).toEqual({
      turnErrors: 1,
      replyLatency: { p95Ms: null, sampleCount: 0 },
    });
  });

  it("acknowledges an already-delivered input without empty-response recovery", async () => {
    const resolved = await resolveTerminal({
      assistant: undefined,
      attemptOverrides: { inputAlreadyDelivered: true },
      runParams: { terminalReplyExpectation: "result-required" },
    });
    expectComplete(resolved);
    expect(resolved.result.payloads).toBeUndefined();
    expect(resolved.result.meta.error).toBeUndefined();
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "silent" });
  });

  it("completes an empty post-tool turn after committed media delivery", async () => {
    const input = makeTerminalInput({
      assistant: emptyAssistant(),
      attemptOverrides: {
        toolMetas: [{ toolName: "tts", isError: false, replaySafe: false }],
        itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        hasToolMediaBlockReply: true,
      },
    });

    const resolved = await resolveEmbeddedRunTerminal(input);

    expectComplete(resolved);
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    expect(resolved.result.meta.error).toBeUndefined();
    expect(resolved.result.payloads ?? []).toEqual([]);
  });

  it.each(["empty", "reasoning", "cleanup"])(
    "preserves a failed harness turn instead of retrying its %s output",
    async (output) => {
      const error = new Error("Provider failed while a tool was pending");
      const cleanupFailed = output !== "empty" && output !== "reasoning";
      const partialText = "The first operation finished.";
      const assistant =
        output === "reasoning"
          ? buildEmbeddedRunnerAssistant({ content: [{ type: "thinking", thinking: "checking" }] })
          : cleanupFailed
            ? textAssistant(partialText, { stopReason: "toolUse" })
            : undefined;
      const payloads = cleanupFailed ? undefined : [];
      const attempt = assistantAttempt(assistant, {
        terminal: { kind: "failed", source: "prompt", error },
        lastToolError: cleanupFailed
          ? { toolName: "exec", error: "Tool execution aborted" }
          : undefined,
        toolMetas: cleanupFailed ? [{ toolName: "exec", isError: true, replaySafe: false }] : [],
        replayMetadata: { hadPotentialSideEffects: cleanupFailed, replaySafe: false },
      });
      const onSuccessfulAuthProfile = vi.fn();
      const input = makeTerminalInput({
        attempt,
        payloadsWithToolMedia: payloads,
        authProfileId: "openai:selected",
        runParams: { onSuccessfulAuthProfile },
      });

      const resolved = await resolveEmbeddedRunTerminal(input);

      expect(resolved).toMatchObject({
        action: "complete",
        result: { meta: { error: { message: error.message, fallbackSafe: false } } },
      });
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
      expect(input.sessionPromptState.suppressNextUserMessagePersistence).toBe(false);
      expect(markEmbeddedRunAuthProfileSuccess).not.toHaveBeenCalled();
      expect(reportEmbeddedRunSuccessfulAuthBinding).not.toHaveBeenCalled();
      expect(onSuccessfulAuthProfile).not.toHaveBeenCalled();
      expect(input.setTerminalLifecycleMeta).toHaveBeenCalledWith(
        expect.objectContaining({ livenessState: "abandoned" }),
      );
      if (resolved.action === "complete") {
        expect(classifyAgentExecResult(resolved.result).status).toBe("error");
        expect(resolved.result.meta.executionTrace?.attempts ?? []).not.toContainEqual(
          expect.objectContaining({ result: "success" }),
        );
        if (cleanupFailed) {
          expect(resolved.result.payloads ?? []).toEqual(payloads ?? []);
          expect(resolved.result.messagingToolSentTexts).toEqual(attempt.messagingToolSentTexts);
        }
      }
    },
  );

  it("preserves a returned saved-state conflict after partial output", async () => {
    const assistant = textAssistant("Preparing delivery.");
    assistant.stopReason = "error";
    assistant.errorCode = "item_conflict";
    assistant.errorMessage = "Saved conversation state rejected";
    const resolved = await resolveTerminal({
      assistant,
      attemptOverrides: { assistantTexts: ["Preparing delivery."] },
      runParams: { messageChannel: "internal" },
    });
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({ code: "item_conflict" });
  });

  it("keeps real internal provider failures visible", async () => {
    const resolved = await resolveTerminal({
      assistant: emptyAssistant({ stopReason: "error", errorMessage: "Authentication failed" }),
      attemptOverrides: {
        terminal: { kind: "failed", source: "prompt", error: new Error("Authentication failed") },
      },
      runParams: {
        messageChannel: "internal",
        inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
      },
    });
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({ message: "Authentication failed" });
    expect(resolved.result.meta.suppressErrorNotice).not.toBe(true);
  });

  it.each([
    [new SqliteWorkerError("private rollback diagnostic", "unavailable"), "unavailable"],
    [
      new SqliteWorkerError("private native diagnostic", "outcome-unknown"),
      "session_actor_reconciliation",
    ],
    [
      decodePostgresError({ name: "error", message: "private native diagnostic", code: "57014" }),
      "57014",
    ],
  ] as const)(
    "preserves storage guidance through the terminal result and cron (%s)",
    async (error, code) => {
      const input = makeTerminalInput({
        assistant: textAssistant("Completed-looking partial answer."),
        attemptOverrides: {
          terminal: { kind: "failed", source: "prompt", error },
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
        },
        payloadsWithToolMedia: [],
      });
      expect(classifyGatewayStorageFailure(error)).toBe(code);
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(resolved.result.meta.error).toMatchObject({
        kind: "incomplete_turn",
        fallbackSafe: false,
      });
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
      expect(resolved.result.payloads).toHaveLength(1);
      expect(resolved.result.payloads?.[0]).toMatchObject({ isError: true });
      const cron = resolveCronPayloadOutcome({
        payloads: resolved.result.payloads ?? [],
        runLevelError: resolved.result.meta.error,
        finalAssistantVisibleText: resolved.result.meta.finalAssistantVisibleText,
        terminalReplyDisposition: resolved.result.meta.terminalReply?.disposition,
      });
      expect(cron.hasFatalErrorPayload).toBe(true);
      for (const text of [
        resolved.result.meta.error?.message,
        ...(resolved.result.payloads ?? []).map((payload) => payload.text),
        cron.summary,
        cron.embeddedRunError,
        ...cron.deliveryPayloads.map((p) => p.text),
      ]) {
        expect(text).toMatch(/check|reopen|retry/i);
        expect(text).toMatch(code === "57014" ? /cancel/i : /confirm|saved/i);
      }
    },
  );

  it.each([
    new Error("Late provider failure"),
    decodePostgresError({ name: "error", message: "Late database cancellation", code: "57014" }),
  ])(
    "keeps external cancellation ahead of a failed attempt during final result construction (%s)",
    async (error) => {
      const assistant = emptyAssistant({ stopReason: "stop" });
      const attempt = makeEmbeddedRunnerAttempt({
        terminal: { kind: "failed", source: "prompt", error },
        lastToolError: { toolName: "exec", error: "Tool execution aborted" },
        currentAttemptAssistant: assistant,
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      });
      const terminalState = resolveEmbeddedRunAttemptTerminalState({
        attempt,
        assistant,
        abortSignal: AbortSignal.abort(),
      });
      const input = makeTerminalInput({ attempt, terminalState });
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(resolved.result.meta).toMatchObject({ aborted: true, livenessState: "blocked" });
      expect(resolved.result.meta.error).toBeUndefined();
      expect(resolved.result.payloads ?? []).not.toContainEqual(
        expect.objectContaining({ isError: true }),
      );
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "pending", "delivered"] as const)(
    "counts an interactive intentional NO_REPLY only with confirmed source delivery: %s",
    async (sourceReplyDeliveryState) => {
      using cleanup = new DisposableStack();
      startSessionTurnHealth();
      cleanup.defer(stopSessionTurnHealth);
      const assistant = textAssistant(SILENT_REPLY_TOKEN);
      const input = makeTerminalInput({
        sourceReplyDeliveryState,
        assistant,
        attemptOverrides: {
          assistantTexts: [SILENT_REPLY_TOKEN],
          currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
        },
        runParams: {
          runId: "silent-run",
          allowEmptyAssistantReplyAsSilent: false,
          trigger: "user",
          inputProvenance: { kind: "external_user" },
        },
      });

      const resolved = await resolveEmbeddedRunTerminal(input);

      expect(readSessionTurnHealth().turnErrors).toBe(0);
      expect(readSessionTurnHealth().replyLatency.sampleCount).toBe(
        sourceReplyDeliveryState === "delivered" ? 1 : 0,
      );
      expectComplete(resolved);
      expect(resolved.result.payloads).toBeUndefined();
      expect(resolved.result.meta.terminalReply).toEqual({ disposition: "silent" });
      expect(resolved.result.meta.livenessState).toBe("working");
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    },
  );

  it("samples an interactive WebChat reply but not internal or delegated summaries", async () => {
    using cleanup = new DisposableStack();
    startSessionTurnHealth();
    cleanup.defer(stopSessionTurnHealth);
    for (const [runId, source] of [
      ["internal", { inputProvenance: { kind: "internal_system" }, messageChannel: "webchat" }],
      ["delegated", { lane: "subagent", messageChannel: "telegram" }],
      ["interactive", { inputProvenance: { kind: "external_user" }, messageChannel: "webchat" }],
    ] as const) {
      const result = await resolveTerminal({
        ...replaySafeTextInput("visible answer"),
        runParams: { runId, trigger: "user", ...source },
      });
      expectComplete(result);
      expect(result.result.meta.terminalReply?.disposition).toBe("visible");
      expect(readSessionTurnHealth().replyLatency.sampleCount).toBe(
        runId === "interactive" ? 1 : 0,
      );
    }
  });

  it.each(["child handoff", "yield"] as const)(
    "keeps an empty visible parent pending without sampling latency on %s",
    async (kind) => {
      const handoff = kind === "child handoff";
      const attempt = makeEmbeddedRunnerAttempt(
        handoff
          ? {
              acceptedSessionSpawns: [
                {
                  runId: "child-run",
                  childSessionKey: "agent:main:subagent:child",
                  expectsCompletionMessage: true,
                },
              ],
            }
          : { yieldDetected: true },
      );
      const runId = "pending-parent";
      using cleanup = new DisposableStack();
      startSessionTurnHealth();
      cleanup.defer(stopSessionTurnHealth);
      emitTrustedDiagnosticEvent({
        type: "run.completed",
        runId,
        outcome: "completed",
        durationMs: 125,
      });
      expect(readSessionTurnHealth().replyLatency).toEqual({ p95Ms: 125, sampleCount: 1 });
      const resolved = await resolveTerminal({
        attempt,
        runParams: { runId, replyOperation: { turnKind: "visible" } as never },
      });
      expectComplete(resolved);
      expect(resolved.result.meta).toMatchObject(
        handoff ? { continuationPending: true } : { yielded: true },
      );
      if (handoff) {
        expect(resolved.result.payloads).toBeUndefined();
        expect(resolved.result.acceptedSessionSpawns).toEqual(attempt.acceptedSessionSpawns);
      }
      expect(readSessionTurnHealth()).toEqual({
        turnErrors: 0,
        replyLatency: { p95Ms: null, sampleCount: 0 },
      });
    },
  );

  it("waits for an accepted child instead of reporting a missing result-required answer", async () => {
    const assistant = textAssistant(SILENT_REPLY_TOKEN);
    const attempt = makeEmbeddedRunnerAttempt({
      assistantTexts: [SILENT_REPLY_TOKEN],
      lastAssistant: assistant,
      currentAttemptAssistant: assistant,
      acceptedSessionSpawns: [
        {
          runId: "child-run",
          childSessionKey: "agent:main:subagent:child",
          expectsCompletionMessage: true,
        },
      ],
    });

    const resolved = await resolveTerminal({
      attempt,
      runParams: {
        replyOperation: { turnKind: "visible" } as never,
        terminalReplyExpectation: "result-required",
      },
    });

    expectComplete(resolved);
    expect(resolved.result.payloads).toBeUndefined();
    expect(resolved.result.meta.continuationPending).toBe(true);
  });

  const detachedImageAttempt = (
    overrides: Parameters<typeof makeEmbeddedRunnerAttempt>[0] = {},
  ) => {
    createMediaGenerationOperation({
      taskId: "task-image",
      runId: "tool:image_generate:run-image",
      taskKind: "image_generation",
      requesterSessionKey: "agent:main:telegram:group:-100",
      requesterAgentId: "main",
      status: "running",
    });
    return makeEmbeddedRunnerAttempt({
      toolMetas: [
        {
          toolName: "image_generate",
          asyncStarted: true,
          asyncTaskRunId: "tool:image_generate:run-image",
        },
      ],
      ...overrides,
    });
  };
  const progressTarget = { tool: "message", provider: "telegram", text: "Making the image now." };
  const progressAck = {
    didSendViaMessagingTool: true,
    messagingToolSentTexts: [progressTarget.text],
    messagingToolSentTargets: [progressTarget],
  };

  it.each([false, true])(
    "settles a media turn only after its final source reply (%s)",
    async (sourceReplyFinal) => {
      const resolved = await resolveTerminal({
        attempt: detachedImageAttempt({
          ...progressAck,
          didDeliverSourceReplyViaMessageTool: true,
          ...(sourceReplyFinal
            ? {}
            : { messagingToolSentTargets: [{ ...progressTarget, sourceReplyFinal }] }),
          messagingToolSourceReplyPayloads: [{ text: progressTarget.text, sourceReplyFinal }],
        }),
        runParams: { replyOperation: { turnKind: "visible" } as never },
      });
      expectComplete(resolved);
      expect(resolved.result.meta.continuationPending).toBe(sourceReplyFinal ? undefined : true);
      if (!sourceReplyFinal) {
        expect(resolved.result.payloads).toBeUndefined();
      }
    },
  );

  it.each([
    { provider: "openai", api: "openai-responses", narration: "none", isError: false },
    { provider: "openai", api: "openai-responses", narration: "commentary", isError: false },
    { provider: "openai", api: "openai-completions", narration: "unphased", isError: false },
    { provider: "anthropic", api: "anthropic-messages", narration: "unphased", isError: false },
    { provider: "ollama", api: "ollama", narration: "unphased", isError: false },
    { provider: "google", api: "google-generative-ai", narration: "unphased", isError: false },
    { provider: "mistral", api: "mistral-conversations", narration: "unphased", isError: false },
    { provider: "ollama", api: "ollama", narration: "unphased", isError: true },
  ])(
    "settles $provider terminal tools with $narration narration only after success (error=$isError)",
    async ({ provider, api, narration, isError }) => {
      const text = "Let me ask which option you prefer.";
      const terminalCall = {
        type: "toolCall" as const,
        id: "terminal-tool-call",
        name: "ask_user",
        arguments: {},
      };
      const narrationBlock = {
        type: "text" as const,
        text,
        ...(narration === "commentary"
          ? { textSignature: JSON.stringify({ v: 1, id: "narration", phase: "commentary" }) }
          : {}),
      };
      const assistant = buildEmbeddedRunnerAssistant({
        provider,
        api,
        stopReason: "toolUse",
        content: narration === "none" ? [terminalCall] : [narrationBlock, terminalCall],
      });
      const toolResult = makeTextToolResult(
        terminalCall.id,
        terminalCall.name,
        "Cancelled.",
        isError,
        0,
      );
      const attempt = assistantAttempt(assistant, {
        assistantTexts: narration === "unphased" ? [text] : [],
        toolMetas: [{ toolName: terminalCall.name, toolCallId: terminalCall.id, terminate: true }],
        itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
        messagesSnapshot: [
          { role: "user", content: [{ type: "text", text: "Ask." }], timestamp: 0 },
          assistant,
          ...(!isError ? [textAssistant("The question was already shown.")] : []),
          toolResult,
        ],
      });
      const input = makeTerminalInput({
        attempt,
        replayState: { hadPotentialSideEffects: true, replayInvalid: true },
      });
      input.prepared = await prepareAttempt({
        runParams: input.runParams,
        admittedRunContext: createTestAdmittedRunContext("run:terminal-resolution"),
        attempt,
        currentAttemptCompletedAssistant: assistant,
        provider,
        model: assistant.model,
        activeErrorContext: { provider, model: assistant.model },
        authProfileStore: input.profileFailureStore,
        contextRecoveryState: input.contextRecoveryState,
        terminalState: input.terminalState,
      });
      const resolved = await resolveEmbeddedRunTerminal(input);
      expectComplete(resolved);
      expect(resolved.result.meta.intentionalTerminalCompletion).toBe(
        isError ? undefined : "tool-batch",
      );
      if (isError) {
        expect(resolved.result.meta.error?.kind).toBe("incomplete_turn");
        expect(resolved.result.payloads?.[0]?.isError).toBe(true);
      } else {
        expect(resolved.result.meta.error).toBeUndefined();
        expect(resolved.result.payloads?.map((payload) => payload.text) ?? []).toEqual(
          narration === "unphased" ? [text] : [],
        );
        expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
        expect(attempt.messagesSnapshot.at(-1)).toBe(toolResult);
      }
    },
  );

  it.each(
    (["cross-chat send", "reaction", "group", "yield"] as const).flatMap((effect) =>
      ["NO_REPLY", " \tNO_REPLY\n"].map((text) => ({ effect, text })),
    ),
  )(
    "honors required external silence after $effect: $text without recovery",
    async ({ effect, text }) => {
      const assistant = textAssistant(text);
      const input = makeTerminalInput({
        assistant,
        attemptOverrides: {
          assistantTexts: [text],
          toolMetas: [
            { toolName: effect === "yield" ? "sessions_yield" : "message", replaySafe: false },
          ],
          itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
          yieldDetected: effect === "yield",
          replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
          ...(effect === "cross-chat send"
            ? { didSendViaMessagingTool: true, messagingToolSentTexts: ["Sent to another chat."] }
            : {}),
        },
        finalAssistantRawText: text,
        runParams: {
          terminalReplyExpectation: "required",
          sessionKey:
            effect === "group"
              ? "agent:main:telegram:group:team"
              : "agent:main:telegram:direct:user",
        },
      });

      const resolved = await resolveEmbeddedRunTerminal(input);

      expectComplete(resolved);
      expect(resolved.result.meta.error).toBeUndefined();
      expect(resolved.result.meta.terminalReply).toEqual({ disposition: "silent" });
      expect(resolved.result.payloads).toBeUndefined();
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    },
  );

  it.each(["subagent", undefined])(
    "requires a real private result (lane=%s) and preserves mixed-token text",
    async (lane) => {
      for (const { text, silent } of [
        { text: "NO_REPLY", silent: true },
        { text: "NO_REPLY.", silent: false },
        { text: '"NO_REPLY"', silent: false },
        { text: '{"action":"NO_REPLY"}', silent: false },
        { text: "NO_REPLY The requested result.", silent: false },
      ]) {
        const input = makeTerminalInput({
          ...replaySafeTextInput(text),
          payloadsWithToolMedia: silent ? [] : [{ text }],
          runParams: { lane, messageChannel: undefined },
        });
        const resolved = await resolveEmbeddedRunTerminal(input);
        if (silent) {
          expect(resolved).toEqual({ action: "retry" });
          expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledOnce();
        } else {
          expectComplete(resolved);
          expect(resolved.result.payloads).toEqual([{ text }]);
          expect(resolved.result.meta.terminalReply).toEqual({ disposition: "visible", text });
        }
      }
    },
  );

  it("surfaces the canonical missing-result outcome for a presentation-hidden acknowledgement", async () => {
    const text = "HEARTBEAT_OK";
    const input = makeTerminalInput({
      ...replaySafeTextInput(text),
      payloadsWithToolMedia: [{ text }],
      payloadsForVisibleCompletion: [],
      runParams: { terminalReplyExpectation: "result-required" },
    });

    const resolved = await resolveEmbeddedRunTerminal(input);

    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      message: "No answer was returned. Ask again if you still need one.",
    });
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "empty" });
    expect(resolved.result.meta.finalAssistantVisibleText).toBeUndefined();
    expect(resolved.result.meta.finalAssistantRawText).toBeUndefined();
    expect(resolved.result.payloads).toBeUndefined();
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  });

  it.each([
    { name: "an optional turn", terminalReplyExpectation: "optional", delivered: false },
    {
      name: "a delivered required result",
      terminalReplyExpectation: "result-required",
      delivered: true,
    },
  ] as const)(
    "does not manufacture a missing-result outcome for $name",
    async ({ terminalReplyExpectation, delivered }) => {
      const text = "HEARTBEAT_OK";
      const input = makeTerminalInput({
        ...replaySafeTextInput(text),
        payloadsWithToolMedia: [{ text }],
        payloadsForVisibleCompletion: [],
        replyDeliveryState: delivered ? "delivered" : "missing",
        runParams: { terminalReplyExpectation },
      });

      const resolved = await resolveEmbeddedRunTerminal(input);

      expectComplete(resolved);
      expect(resolved.result.meta.error).toBeUndefined();
      expect(resolved.result.payloads).toEqual([{ text }]);
      expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    },
  );

  it("completes optional empty output without recovery or a silent classification", async () => {
    const input = makeTerminalInput({ runParams: { terminalReplyExpectation: "optional" } });
    const resolved = await resolveEmbeddedRunTerminal(input);

    expectComplete(resolved);
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "empty" });
    expect(resolved.result.meta.error).toBeUndefined();
    expect(resolved.result.payloads).toBeUndefined();
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  });

  it("retries reasoning-only output and surfaces a retained presentation after exhaustion", async () => {
    const assistant = reasoningAssistant("rs_terminal", "internal reasoning");
    const attempt = assistantAttempt(assistant, {
      finalPresentation,
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    });
    const retryInput = makeTerminalInput({
      attempt,
      runParams: { allowEmptyAssistantReplyAsSilent: true, terminalReplyExpectation: "required" },
    });

    await expect(resolveEmbeddedRunTerminal(retryInput)).resolves.toEqual({ action: "retry" });
    expect(retryInput.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
      REASONING_ONLY_RETRY_INSTRUCTION,
    );

    const exhaustedInput = makeTerminalInput({
      attempt,
      retryState: { reasoningOnlyAttempts: 2 },
      readTerminalToolPresentation: () =>
        "Web fetch completed.\nOrigin: https://example.com\nStatus: 200",
    });
    const exhausted = await resolveEmbeddedRunTerminal(exhaustedInput);

    expectComplete(exhausted);
    expect(exhausted.result.payloads).toEqual([
      {
        text:
          "Web fetch completed.\nOrigin: https://example.com\nStatus: 200\n\n" +
          "No answer was returned. Ask again if you still need one.",
        isError: true,
        isStatusNotice: true,
      },
    ]);
    expect(exhausted.result.meta.error).toMatchObject({
      kind: "incomplete_turn",
      fallbackSafe: false,
      terminalPresentation: true,
    });
    expect(exhausted.result.meta.terminalReply).toEqual({ disposition: "empty" });
    expect(exhausted.result.meta.finalAssistantVisibleText).toBeUndefined();
    expect(exhausted.result.meta.finalAssistantRawText).toBeUndefined();
  });

  it.each([
    { provider: "anthropic", api: "anthropic-messages", thinkingSignature: "sig" },
    { provider: "kimi", api: "anthropic-messages", thinkingSignature: "" },
    { provider: "openai", api: "openai-responses", thinkingSignature: '{"id":"rs_1"}' },
    { provider: "openai", api: "openai-completions", thinkingSignature: "" },
  ] as const)(
    "continues $provider/$api reasoning only while replay keeps the turn",
    async ({ provider, api, thinkingSignature }) => {
      const model = makeProviderModelFixture({
        provider,
        api,
        id: "reasoning-model",
        baseUrl: "https://example.test",
      });
      const user = { role: "user", content: "Answer the question.", timestamp: 0 } as const;
      for (const stopReason of ["stop", "length"] as const) {
        const assistant = buildEmbeddedRunnerAssistant({
          provider,
          api,
          model: model.id,
          stopReason,
          content: [{ type: "thinking", thinking: "Partial reasoning.", thinkingSignature }],
        });
        // Both replay owners omit a token-limited reasoning-only turn from the next request.
        const replay = stopReason === "stop" ? [user, assistant] : [user];
        expect(normalizeAssistantReplayContent([user, assistant])).toEqual(replay);
        expect(transformTransportMessages([user, assistant], model)).toEqual(replay);
        const input = makeTerminalInput({
          attempt: assistantAttempt(assistant, {
            currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
          }),
          activeErrorContext: { provider, model: model.id },
          modelApi: api,
        });

        const resolved = await resolveEmbeddedRunTerminal(input);

        if (stopReason === "stop") {
          expect(resolved).toEqual({ action: "retry" });
          expect(input.sessionPromptState.activateInternalPrompt).toHaveBeenCalledWith(
            REASONING_ONLY_RETRY_INSTRUCTION,
          );
          continue;
        }
        expectComplete(resolved);
        expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
        expect(resolved.result.payloads).toEqual([
          {
            text: "⚠️ The model reached its output token limit before generating an answer. Please try again.",
            isError: true,
          },
        ]);
        expect(resolved.result.meta.error).toMatchObject({
          kind: "incomplete_turn",
          fallbackSafe: true,
        });
        expect(
          classifyEmbeddedAgentRunResultForModelFallback({
            provider,
            model: model.id,
            result: resolved.result,
          }),
        ).toMatchObject({ code: "incomplete_result" });
      }
    },
  );

  it("keeps a prepared answer when a later assistant message is reasoning-only", async () => {
    const answerText = "The operation completed successfully.";
    const answer = textAssistant(answerText);
    const reasoningOnly = reasoningAssistant("rs_retained", "The earlier answer is complete.");
    const attempt = {
      ...assistantAttempt(reasoningOnly, {
        assistantTexts: [answerText],
        messagesSnapshot: [
          { role: "user", content: "Run the operation.", timestamp: 0 },
          answer,
          reasoningOnly,
        ],
        toolMetas: [
          { toolName: "write", replaySafe: false },
          { toolName: "exec", replaySafe: false },
        ],
        itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      }),
      keptAnswer: { assistant: answer, messageIndex: 1 },
    };

    const resolved = await resolveTerminal({
      attempt,
      payloadsWithToolMedia: [{ text: answerText }],
      finalAssistantVisibleText: answerText,
      finalAssistantRawText: answerText,
    });

    expectComplete(resolved);
    expect(resolved.result.payloads).toEqual([{ text: answerText }]);
    expect(resolved.result.meta.error).toBeUndefined();
  });

  it("suppresses duplicate user persistence when retrying a missing assistant", async () => {
    const attempt = makeEmbeddedRunnerAttempt({
      lastAssistant: undefined,
      currentAttemptAssistant: undefined,
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    });
    const input = makeTerminalInput({ attempt });

    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    expect(input.sessionPromptState.suppressNextUserMessagePersistence).toBe(true);
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
  });

  it("activates the prompt owner when compaction interrupts the visible answer", async () => {
    const input = makeTerminalInput({
      assistant: emptyAssistant({ stopReason: "length" }),
      attemptOverrides: {
        currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
      },
      attemptCompactionCount: 1,
    });

    await expect(resolveEmbeddedRunTerminal(input)).resolves.toEqual({ action: "retry" });
    expect(input.sessionPromptState.activateCompactionContinuation).toHaveBeenCalledWith(
      expect.stringContaining("Continue from the compacted transcript"),
    );
  });

  it("reports exhausted finalization as a failed required reply", async () => {
    const resolved = await resolveTerminal({
      assistant: emptyAssistant(),
      attemptOverrides: {
        toolMetas: [{ toolName: "write", replaySafe: false }],
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      },
      runParams: { allowEmptyAssistantReplyAsSilent: true, terminalReplyExpectation: "required" },
      replayState: { hadPotentialSideEffects: true, replayInvalid: true },
      settledTurnFinalizationOutcome: "failed",
    });
    expectComplete(resolved);
    expect(resolved.result.payloads?.[0]).toMatchObject({ isError: true });
    expect(resolved.result.meta.error?.kind).toBe("incomplete_turn");
    expect(resolved.result.meta.terminalReply).toEqual({ disposition: "empty" });
    expect(resolved.result.meta.finalAssistantVisibleText).toBeUndefined();
    expect(resolved.result.meta.finalAssistantRawText).toBeUndefined();
  });

  it.each([
    ["partial text", "Here is the first half of the answer", undefined, true],
    ["terminal media", "Chart attached", ["https://example.invalid/chart.png"], false],
  ] satisfies [string, string, string[] | undefined, boolean][])(
    "adds a length-stop notice only for %s",
    async (_kind, text, toolMediaUrls, truncated) => {
      const resolved = await resolveTerminal({
        assistant: textAssistant(text, { stopReason: "length" }),
        runParams: buildEmbeddedRunContext({
          run: createTestFollowupRun({ sessionKey: "agent:main:game" }).run,
          sessionCtx: { Provider: "webchat", OriginatingChannel: "webchat", ChatType: "direct" },
          hasRepliedRef: undefined,
        }),
        attemptOverrides: {
          assistantTexts: [text],
          finalPresentation,
          toolMediaUrls,
          currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
        },
        payloadsWithToolMedia: [{ text }],
      });
      expectComplete(resolved);
      expect(resolved.result.payloads).toEqual(
        truncated ? [{ text }, { text: TRUNCATED_REPLY_NOTICE_TEXT }] : [{ text }],
      );
      expect(
        classifyEmbeddedAgentRunResultForModelFallback({
          provider: "openai",
          model: "partial-answer",
          result: resolved.result,
        }),
      ).toBeNull();
      if (truncated) {
        const notice = resolved.result.payloads?.[1];
        expect(
          notice && getReplyPayloadMetadata(notice)?.sourceReplyTranscriptMirror,
        ).toMatchObject({
          sessionKey: "agent:main:game",
          text: TRUNCATED_REPLY_NOTICE_TEXT,
        });
        expect(resolved.result.meta.error).toBeUndefined();
        expect(resolved.result.meta.livenessState).toBe("working");
      }
    },
  );
});
