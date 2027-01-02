import { assert, expect, it } from "vitest";
import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { resolveDeferredLifecycleTerminal } from "../../../auto-reply/reply/agent-lifecycle-terminal.js";
import { PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE } from "../../../llm/types.js";
import {
  isProviderRefusalNoticeText,
  POSSIBLE_TOOL_SIDE_EFFECTS_NOTE,
  PROVIDER_CYBER_POLICY_NOTICE,
} from "../../../shared/assistant-error-format.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../../shared/provider-refusal-notice.test-support.js";
import { readAgentTerminalPayloadSnapshot } from "../../agent-terminal-snapshot.js";
import { createSettledProviderFailureAttempt } from "./settled-turn-finalization.test-support.js";
import { prepareAttempt } from "./terminal-preparation.test-support.js";
import { resolveEmbeddedRunTerminal } from "./terminal-resolution.js";
import {
  emptyAssistant,
  expectComplete,
  makeTerminalInput,
} from "./terminal-resolution.test-support.js";

const providerReplay = {
  v: 1,
  type: "anthropic-compaction",
  data: "summary",
  provider: "anthropic",
  api: "anthropic-messages",
  model: "claude-sonnet-4-6",
  baseUrlHash: "route-a",
} as const;

function refusalInput(
  assistant: ReturnType<typeof emptyAssistant>,
  lastAssistant?: ReturnType<typeof emptyAssistant>,
) {
  return makeTerminalInput({
    assistant,
    attemptOverrides: {
      assistantTexts: [],
      lastAssistant,
      currentAttemptReplayMetadata: { hadPotentialSideEffects: false, replaySafe: true },
    },
    retryState: { emptyResponseAttempts: 1 },
  });
}

it.each(["prior turn", "current attempt"])(
  "resolves compaction with a refusal in %s",
  async (refusalOwner) => {
    const refusal = emptyAssistant({
      provider: "anthropic",
      api: "anthropic-messages",
      model: "claude-sonnet-4-6",
      stopReason: "error",
      diagnostics: [
        {
          type: "provider_refusal",
          timestamp: 0,
          details: { provider: "anthropic", category: "cyber" },
        },
      ],
    });
    const assistant = emptyAssistant({
      ...refusal,
      stopReason: refusalOwner === "current attempt" ? "error" : "stop",
      diagnostics: refusalOwner === "current attempt" ? refusal.diagnostics : undefined,
    });
    const input = {
      ...refusalInput(assistant, refusalOwner === "prior turn" ? refusal : assistant),
      attemptCompactionCount: 1,
    };
    const resolved = await resolveEmbeddedRunTerminal(input);

    if (refusalOwner === "current attempt") {
      expect(resolved).toMatchObject({
        action: "complete",
        result: {
          meta: { error: { kind: "incomplete_turn", fallbackSafe: false } },
          payloads: [
            {
              isError: true,
              text: PROVIDER_REFUSAL_NOTICE,
            },
          ],
        },
      });
    } else {
      expect(resolved).toEqual({ action: "retry" });
    }
    const continuations = refusalOwner === "current attempt" ? 0 : 1;
    expect(input.retryState.compactionContinuationAttempts).toBe(continuations);
  },
);

it.each([
  { failureSource: "assistant", preparedReply: false, hadPotentialSideEffects: false },
  { failureSource: "prompt", preparedReply: false, hadPotentialSideEffects: false },
  { failureSource: "prompt", preparedReply: true, hadPotentialSideEffects: false },
  { failureSource: "prompt", preparedReply: false, hadPotentialSideEffects: true },
])(
  "preserves the structured refusal for $failureSource errors (prepared=$preparedReply, side effects=$hadPotentialSideEffects)",
  async ({ failureSource, preparedReply, hadPotentialSideEffects }) => {
    const explanation = "Service unavailable. Try again.";
    const rawError = `Anthropic refusal (category: reasoning_extraction): ${explanation}`;
    const refusalText = PROVIDER_REFUSAL_NOTICE;
    const payloadText = hadPotentialSideEffects
      ? `${refusalText} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`
      : refusalText;
    const assistant = emptyAssistant({
      provider: "anthropic",
      api: "anthropic-messages",
      model: "claude-sonnet-4-6",
      stopReason: "error",
      errorMessage: rawError,
      diagnostics: [
        {
          type: "provider_refusal",
          timestamp: 0,
          details: { provider: "anthropic", category: "reasoning_extraction", explanation },
        },
      ],
    });
    const input = makeTerminalInput({
      assistant,
      attemptOverrides: {
        terminal:
          failureSource === "prompt"
            ? { kind: "failed", source: "prompt", error: new Error(rawError) }
            : { kind: "ok" },
        replayMetadata: {
          hadPotentialSideEffects,
          replaySafe: !hadPotentialSideEffects,
        },
      },
      payloadsWithToolMedia: preparedReply ? [{ isError: true, text: payloadText }] : [],
    });

    const resolved = await resolveEmbeddedRunTerminal(input);
    expectComplete(resolved);
    expect(resolved.result).toMatchObject({
      payloads: [{ isError: true, text: payloadText }],
      meta: {
        error: { kind: "incomplete_turn", message: payloadText, fallbackSafe: false },
        terminalReply: { disposition: "visible", text: payloadText },
      },
    });
    expect(resolved.result.meta.error).not.toHaveProperty("reason");
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    expect(
      JSON.stringify({
        payloads: resolved.result.payloads,
        error: resolved.result.meta.error,
        terminalReply: resolved.result.meta.terminalReply,
      }),
    ).not.toContain(explanation);
  },
);

it("retains the tool-effects warning when preparing a refusal after a settled write", async () => {
  const snapshot = {
    version: 1,
    agentSuccess: "false",
    lastMessageRole: "assistant",
    finalTextState: "empty",
    errorSource: "final_assistant",
    lastAssistantStopReason: "error",
    mediaObserved: "unknown",
  } as const;
  const attempt = createSettledProviderFailureAttempt({ agentTerminal: snapshot });
  const assistant = attempt.currentAttemptCompletedAssistant;
  if (!assistant) {
    throw new Error("Missing completed assistant");
  }
  assistant.errorMessage = "Anthropic refusal: Service unavailable. Try again.";
  assistant.diagnostics = [
    {
      type: "provider_refusal",
      timestamp: 0,
      details: { provider: "anthropic", category: "reasoning_extraction" },
    },
  ];
  attempt.terminal = { kind: "failed", source: "prompt", error: new Error(assistant.errorMessage) };
  const input = makeTerminalInput({ attempt, attemptAssistant: assistant });
  input.prepared = await prepareAttempt({
    attempt,
    currentAttemptCompletedAssistant: assistant,
    terminalState: input.terminalState,
    runParams: input.runParams,
  });
  const refusalText = PROVIDER_REFUSAL_NOTICE;
  expect(input.prepared.payloadsForVisibleCompletion).toMatchObject([
    { isError: true, text: refusalText },
  ]);
  const preparedPayloads = input.prepared.payloadsWithToolMedia;
  const preparedError = preparedPayloads?.[0];
  if (!preparedPayloads || !preparedError) {
    throw new Error("Missing prepared refusal");
  }
  const mediaPayload = { mediaUrls: ["https://example.invalid/note.png"] };
  preparedPayloads.push(mediaPayload);

  const resolved = await resolveEmbeddedRunTerminal(input);
  expectComplete(resolved);
  const visibleText = `${refusalText} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}`;
  expect(resolved.result).toMatchObject({
    payloads: [{ isError: true, text: visibleText }, mediaPayload],
    meta: {
      error: { kind: "incomplete_turn", message: visibleText, fallbackSafe: false },
      terminalReply: { disposition: "visible", text: visibleText },
    },
  });
  expect(resolved.result.payloads?.[1]).toBe(mediaPayload);
  expect(resolved.result.payloads?.map(getReplyPayloadMetadata)).toEqual([
    getReplyPayloadMetadata(preparedError),
    undefined,
  ]);
  expect(resolved.result.payloads?.map(readAgentTerminalPayloadSnapshot)).toEqual([
    snapshot,
    undefined,
  ]);
  expect(preparedError.text).toBe(refusalText);
});

it.each([
  ["format", true],
  ["model_not_found", false],
] as const)("settles a provider's own %s sentence after a write: %s", async (reason, settled) => {
  const attempt = createSettledProviderFailureAttempt();
  const assistant = attempt.currentAttemptCompletedAssistant;
  assert(assistant);
  assistant.errorMessage = "403 Request blocked";
  const input = makeTerminalInput({ attempt, attemptAssistant: assistant });
  const sentence = "Start a new chat.";
  input.prepared = await prepareAttempt({
    attempt,
    currentAttemptCompletedAssistant: assistant,
    terminalState: input.terminalState,
    runParams: input.runParams,
    providerOwner: {
      id: "fixture",
      classifyFailoverReason: () => reason,
      formatUserFacingError: () => sentence,
    },
  });
  const resolved = await resolveEmbeddedRunTerminal(input);
  expectComplete(resolved);
  const { payloads, meta } = resolved.result;
  const text = settled ? `${sentence} ${POSSIBLE_TOOL_SIDE_EFFECTS_NOTE}` : sentence;
  expect(payloads).toMatchObject([{ isError: true, text }]);
  expect(meta.error?.notice).toBe(settled ? text : undefined);
  const terminal = resolveDeferredLifecycleTerminal(resolved.result, sentence, undefined);
  expect(terminal.error).toBe(text);
  expect(terminal.metadata.summaryAsTitle).toBe(settled || undefined);
});

it.each([false, true])(
  "keeps canonical policy notice after tools (prepared=%s)",
  async (prepared) => {
    const rawError = "503 Service unavailable. Try again.";
    const assistant = emptyAssistant({
      stopReason: "error",
      errorCode: "cyber_policy",
      errorMessage: rawError,
      diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { provider: "openai" } }],
    });
    const input = makeTerminalInput({
      assistant,
      attemptOverrides: {
        currentAttemptCompletedAssistant: prepared ? assistant : undefined,
        terminal: { kind: "failed", source: "prompt", error: new Error(rawError) },
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      },
    });
    if (prepared) {
      input.prepared = await prepareAttempt({
        attempt: input.attempt,
        currentAttemptCompletedAssistant: assistant,
        terminalState: input.terminalState,
        runParams: input.runParams,
      });
    }
    const resolved = await resolveEmbeddedRunTerminal(input);
    expectComplete(resolved);
    expect(resolved.result).toMatchObject({
      payloads: [{ text: PROVIDER_CYBER_POLICY_NOTICE, isError: true }],
      meta: {
        error: { message: PROVIDER_CYBER_POLICY_NOTICE, fallbackSafe: false },
        terminalReply: { disposition: "visible", text: PROVIDER_CYBER_POLICY_NOTICE },
      },
    });
    expect(isProviderRefusalNoticeText(resolved.result.payloads?.[0]?.text ?? "")).toBe(true);
  },
);

it.each([false, true])("resolves incomplete turns with fallbackSafe=%s", async (fallbackSafe) => {
  const assistant = emptyAssistant(
    fallbackSafe
      ? { stopReason: "length" }
      : {
          stopReason: "error",
          errorCode: PROVIDER_POST_DISPATCH_AMBIGUITY_ERROR_CODE,
          providerReplay,
        },
  );
  const priorRefusal = fallbackSafe
    ? emptyAssistant({
        stopReason: "error",
        diagnostics: [{ type: "provider_refusal", timestamp: 0, details: { provider: "openai" } }],
      })
    : undefined;
  const input = refusalInput(assistant, priorRefusal);
  expect(await resolveEmbeddedRunTerminal(input)).toMatchObject({
    action: "complete",
    result: { meta: { error: { kind: "incomplete_turn", fallbackSafe } } },
  });
});
