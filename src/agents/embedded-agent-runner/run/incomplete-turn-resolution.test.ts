import { APIError } from "openai/core/error";
import { describe, expect, it } from "vitest";
import { projectProviderError } from "../../../../packages/ai/src/utils/provider-error.js";
import { isProviderRefusalNoticeText } from "../../../shared/assistant-error-format.js";
import { PROVIDER_REFUSAL_NOTICE } from "../../../shared/provider-refusal-notice.test-support.js";
import {
  MISSING_REPLY_NOTICE_TEXT,
  MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT,
} from "../../reply-completion.js";
import {
  buildEmbeddedRunnerAssistant,
  makeEmbeddedRunnerAttempt,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import {
  resolveIncompleteTurnPayloadText,
  resolveReplayInvalidFlag,
  resolveRunLivenessState,
} from "./incomplete-turn-resolution.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

function payloadText(attempt: EmbeddedRunAttemptResult, payloadCount = 0) {
  return resolveIncompleteTurnPayloadText({
    payloadCount,
    aborted: false,
    externalAbort: false,
    timedOut: false,
    attempt,
  });
}

function refusalAttempt(provider: string, replaySafe: boolean) {
  const assistant = buildEmbeddedRunnerAssistant({
    provider,
    stopReason: "error",
    diagnostics: [
      { type: "provider_refusal", timestamp: 0, details: { provider, category: "cyber" } },
    ],
  });
  return makeEmbeddedRunnerAttempt({
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    replayMetadata: { hadPotentialSideEffects: !replaySafe, replaySafe },
  });
}

describe("incomplete-turn terminal metadata", () => {
  it.each([
    ["reasoning.summary", "reasoning summary setting"],
    ["reasoning.effort", "/think minimal"],
    ["service_tier", "LLM request rejected: Reasoning is required"],
  ] as const)("uses the rejected field from a thrown prompt error for %s", (param, hint) => {
    const detail = { type: "invalid_request_error", message: "Reasoning is required.", param };
    const message = "400 " + detail.message;
    const body = { error: detail, trace: "PRIVATE_DIAGNOSTIC" };
    const clipped = projectProviderError({
      status: 400,
      message,
      body: { trace: "PRIVATE_DIAGNOSTIC".repeat(60), error: detail },
    });
    expect(clipped.errorBody).toContain("[truncated]");
    for (const error of [
      Object.assign(new Error(message), { errorBody: JSON.stringify(body) }),
      Object.assign(new Error(message), { param, status: 400 }),
      Object.assign(new Error(message), { body }),
      Object.assign(new Error(message), { response: { status: 400, body: JSON.stringify(body) } }),
      Object.assign(new Error(message), { response: { status: 400, data: body } }),
      Object.assign(new Error(clipped.errorMessage), clipped),
      new APIError(400, detail, undefined, new Headers()),
    ]) {
      const text = payloadText(
        makeEmbeddedRunnerAttempt({ terminal: { kind: "failed", source: "prompt", error } }),
      );
      expect(text).toContain(hint);
      expect(text).not.toContain("PRIVATE");
    }
  });

  it.each(["length", "visible", "tool"] as const)(
    "does not replace the existing %s outcome with a hidden-reasoning notice",
    (kind) => {
      const assistant = buildEmbeddedRunnerAssistant({
        stopReason: kind === "length" ? "length" : "stop",
        content:
          kind === "visible"
            ? [{ type: "text", text: "Hi." }]
            : kind === "tool"
              ? [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }]
              : [],
        diagnostics: [{ type: "reasoning_suppressed", timestamp: 0 }],
      });
      const text = payloadText(
        makeEmbeddedRunnerAttempt({
          currentAttemptAssistant: assistant,
          lastAssistant: assistant,
        }),
        kind === "visible" ? 1 : 0,
      );
      if (kind === "length") {
        expect(text).toBe(
          "⚠️ The model reached its output token limit before generating an answer. Please try again.",
        );
      } else if (kind === "visible") {
        expect(text).toBeNull();
      } else {
        expect(text ?? "").not.toContain("returned only reasoning");
      }
    },
  );
  it("uses the captured language for failed prompts and incomplete tool calls, preserving refusals", () => {
    const german = (attempt: EmbeddedRunAttemptResult) =>
      resolveIncompleteTurnPayloadText({
        payloadCount: 0,
        aborted: false,
        externalAbort: false,
        timedOut: false,
        hadPotentialSideEffects: true,
        attempt,
        terminalFailure: {
          provider: "openai",
          runParams: { config: { messages: { locale: "en" } }, messageLocale: "de" },
          prepared: { payloadsForVisibleCompletion: [] },
        },
      });
    const error = new Error("HTTP 400: invalid request");
    const prompt = makeEmbeddedRunnerAttempt({
      terminal: { kind: "failed", source: "prompt", error },
    });
    expect(german(prompt)).toContain(
      "Modellanfrage abgewiesen: invalid request\n\nEinige Aktionen könnten bereits ausgeführt worden sein.",
    );
    const lastAssistant = buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorCode: "incomplete_tool_call",
      errorMessage: "PRIVATE_PROVIDER_DETAIL",
      content: [],
    });
    expect(german(makeEmbeddedRunnerAttempt({ lastAssistant }))).toBe(
      "⚠️ Die Aufgabe konnte nicht abgeschlossen werden. Einige Aktionen können bereits ausgeführt worden sein. Prüfe ihre Ergebnisse, bevor du fortfährst.",
    );
    expect(isProviderRefusalNoticeText(german(refusalAttempt("anthropic", false)) ?? "")).toBe(
      true,
    );
  });

  it("accepts a completed speech-only answer with provider reasoning", () => {
    const assistant = buildEmbeddedRunnerAssistant({
      content: [
        { type: "thinking", thinking: "Prepare a spoken greeting.", thinkingSignature: "" },
        { type: "text", text: "" },
      ],
      openclawDelivery: { tts: { tagged: true, text: "Have a lovely day." } },
    });
    const attempt = makeEmbeddedRunnerAttempt({
      assistantTexts: [],
      currentAttemptAssistant: assistant,
      currentAttemptCompletedAssistant: assistant,
    });

    expect(payloadText(attempt, 1)).toBeNull();
  });

  it("keeps the tool-effects warning with reasoning-disabled configuration advice", () => {
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "local",
      model: "proof-model",
      stopReason: "error",
      errorCode: "reasoning_disabled",
      content: [],
      diagnostics: [{ type: "reasoning_suppressed", timestamp: 0 }],
    });
    const attempt = makeEmbeddedRunnerAttempt({
      currentAttemptAssistant: assistant,
      lastAssistant: assistant,
      toolMetas: [{ toolName: "write" }],
      replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    });

    expect(payloadText(attempt)).toBe(
      "local/proof-model returned only reasoning while configured reasoning: false. " +
        "Set reasoning: true for this model in models.providers.local.models or choose a non-thinking model. " +
        "Note: some tool actions may have already been executed — please verify before retrying.",
    );
  });

  it("keeps the side-effect warning when the terminal error is a provider refusal", () => {
    const attempt = refusalAttempt("anthropic", false);

    expect(payloadText(attempt)).toBe(
      `${PROVIDER_REFUSAL_NOTICE} Note: some tool actions may have already been executed — please verify before retrying.`,
    );
  });

  it("explains a code-only Responses policy stop after tools have run", () => {
    const assistant = buildEmbeddedRunnerAssistant({
      provider: "openai",
      api: "openai-responses",
      stopReason: "error",
      errorCode: "cyber_policy",
      errorType: "invalid_request",
      errorMessage: "Synthetic private provider diagnostic.",
    });
    const attempt = makeEmbeddedRunnerAttempt({
      currentAttemptAssistant: assistant,
      lastAssistant: assistant,
      replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    });
    const notice = payloadText(attempt);

    expect(notice).toBe(
      "The provider stopped this reply under its cybersecurity policy. Check any tool results first.",
    );
    expect(resolveReplayInvalidFlag({ attempt, incompleteTurnText: notice })).toBe(true);
  });

  it("keeps an explicitly replay-safe structured provider refusal replayable", () => {
    const attempt = refusalAttempt("openai", true);
    const incompleteTurnText = payloadText(attempt);

    expect(incompleteTurnText).toBe(PROVIDER_REFUSAL_NOTICE);
    expect(resolveReplayInvalidFlag({ attempt, incompleteTurnText })).toBe(false);
  });

  it("keeps completed tool-use evidence incomplete when the current transcript slice is absent", () => {
    const assistant = buildEmbeddedRunnerAssistant({ stopReason: "toolUse" });
    const attempt = makeEmbeddedRunnerAttempt({
      assistantTexts: ["Let me update the file..."],
      toolMetas: [{ toolName: "write" }],
      lastAssistant: assistant,
      currentAttemptAssistant: undefined,
      currentAttemptCompletedAssistant: assistant,
    });

    expect(payloadText(attempt, 1)).toBe(
      "No answer was returned. Ask again if you still need one. Note: some tool actions may have already been executed — please verify before retrying.",
    );
  });

  it("does not treat a tool result token as an assistant final", () => {
    const attempt = makeEmbeddedRunnerAttempt({
      toolMetas: [{ toolName: "exec" }],
      messagesSnapshot: [
        {
          role: "toolResult",
          content: [{ type: "text", text: "NO_REPLY" }],
          details: { aggregated: "NO_REPLY" },
        } as unknown as EmbeddedRunAttemptResult["messagesSnapshot"][number],
      ],
    });
    expect(payloadText(attempt)).not.toBeNull();
  });

  it("marks compaction-timeout retries as paused and replay-invalid", () => {
    const attempt = makeEmbeddedRunnerAttempt({
      terminal: { kind: "timeout", phase: "compaction", source: "runtime" },
    });

    expect(resolveReplayInvalidFlag({ attempt })).toBe(true);
    expect(
      resolveRunLivenessState({
        payloadCount: 0,
        aborted: true,
        timedOut: true,
        attempt,
      }),
    ).toBe("paused");
  });
});

describe("unanswered tool failure without a warning publisher", () => {
  function failedToolAttempt(params: { sideEffects: boolean; text?: string }) {
    const assistant = buildEmbeddedRunnerAssistant({
      content: params.text ? [{ type: "text", text: params.text }] : [],
    });
    return makeEmbeddedRunnerAttempt({
      currentAttemptAssistant: assistant,
      lastAssistant: assistant,
      toolMetas: [{ toolName: "exec", isError: true }],
      lastToolError: { toolName: "exec", executionStarted: false },
      replayMetadata: {
        hadPotentialSideEffects: params.sideEffects,
        replaySafe: !params.sideEffects,
      },
    });
  }
  const resolve = (attempt: EmbeddedRunAttemptResult, payloadCount = 0, withoutWarning = true) =>
    resolveIncompleteTurnPayloadText({
      payloadCount,
      aborted: false,
      externalAbort: false,
      timedOut: false,
      ...(withoutWarning ? { withoutToolFailureWarning: true as const } : {}),
      attempt,
    });

  it("defers to the host tool warning when one is published", () => {
    expect(resolve(failedToolAttempt({ sideEffects: false }), 0, false)).toBeNull();
  });

  it.each([
    [false, MISSING_REPLY_NOTICE_TEXT],
    [true, MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT],
  ] as const)(
    "reports the missing answer by replay evidence (side effects: %s)",
    (sideEffects, text) => {
      expect(resolve(failedToolAttempt({ sideEffects }))).toBe(text);
    },
  );

  it.each([
    ["silence", "NO_REPLY", 0],
    ["an answer", "The command could not run, so I checked the file instead.", 1],
    ["media", "MEDIA:./reply.txt", 1],
  ] as const)("keeps %s after the tool failure", (_kind, text, payloadCount) => {
    expect(resolve(failedToolAttempt({ sideEffects: true, text }), payloadCount)).toBeNull();
  });
});

describe("tool-authored source replies", () => {
  it.each([
    [
      "earlier-call",
      "later-call",
      "read",
      "Earlier answer.",
      undefined,
      "No answer was returned. Ask again if you still need one.",
    ],
    [
      "tool_1",
      "tool_1",
      "order_status",
      "Pedido SO1 creado.",
      [{ toolName: "order_status", meta: "orderId=SO1" }],
      null,
    ],
  ] as const)(
    "only completes the owning tool-use turn (%s / %s)",
    (replyId, callId, name, text, toolMetas, expected) => {
      const assistant = buildEmbeddedRunnerAssistant({
        stopReason: "toolUse",
        content: [
          {
            type: "toolCall",
            id: callId,
            name,
            arguments: name === "order_status" ? { orderId: "SO1" } : {},
          },
        ],
      });
      const attempt = makeEmbeddedRunnerAttempt({
        lastAssistant: assistant,
        sourceReplyDeliveryState: "missing",
        ...(toolMetas ? { assistantTexts: [], toolMetas: [...toolMetas] } : {}),
        messagingToolSourceReplyPayloads: [
          {
            text,
            sourceReplyFinal: true,
            toolAuthored: true,
            toolAuthoredForToolCallId: replyId,
          },
        ],
      });
      expect(payloadText(attempt, 1)).toBe(expected);
    },
  );
});
