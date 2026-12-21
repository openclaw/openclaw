import { describe, expect, it, onTestFinished, vi } from "vitest";
vi.mock("../../../plugins/provider-hook-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../plugins/provider-hook-runtime.js")>();
  return {
    ...actual,
    resolveProviderHookPlugin: () => undefined,
    resolveProviderPluginsForHooks: () => [],
  };
});

import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveCronPayloadOutcome } from "../../../cron/isolated-agent/helpers.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatBillingErrorMessage } from "../../failover/user-copy.js";
import { MODEL_REQUEST_POLICY_DENIED_TEXT } from "../../harness/errors.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../sandbox/runtime-status.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import { captureAgentTerminalSnapshot } from "./attempt-terminal-snapshot.js";
import {
  buildPayloads,
  makePayloadAssistant as makeAssistant,
  expectSinglePayloadText,
  expectSingleToolErrorPayload,
} from "./payloads.test-helpers.js";
import { resolveEmbeddedRunAttemptTerminalOutcome } from "./terminal-outcome.js";

describe("buildEmbeddedRunPayloads tool-error silence", () => {
  it.each([false, true, undefined])(
    "suppresses authored silence (mutatingAction=%s)",
    (mutatingAction) => {
      const lastToolError = {
        toolName: "codex_apps.slack.slack_read_thread",
        error: "429",
        mutatingAction,
      };
      expect(buildPayloads({ assistantTexts: ["NO_REPLY"], lastToolError })).toHaveLength(0);
    },
  );

  it("does not append a bash warning after the agent edits its Slack answer and finishes silently", () => {
    expect(
      buildPayloads({
        assistantTexts: ["NO_REPLY"],
        lastAssistant: makeAgentAssistantMessage({ content: [{ type: "text", text: "NO_REPLY" }] }),
        didSendViaMessagingTool: true,
        lastToolError: {
          toolName: "bash",
          error: "rg: src/optional-panel: No such file or directory",
          mutatingAction: true,
        },
      }),
    ).toHaveLength(0);
  });

  it.each<{
    name: string;
    assistantTexts?: string[];
    isCronTrigger?: true;
    runAborted?: true;
    outcome?: "no_change" | "progress";
  }>([
    { name: "a run without an answer", assistantTexts: [] },
    { name: "a scheduled run", isCronTrigger: true },
    { name: "an aborted run", runAborted: true },
    { name: "a scheduled no_change result", isCronTrigger: true, outcome: "no_change" },
    { name: "a scheduled progress summary", isCronTrigger: true, outcome: "progress" },
  ])(
    "reports a NO_REPLY tool failure for $name unless a summary covers it",
    ({ name, outcome, assistantTexts = ["NO_REPLY"], ...run }) => {
      const result = outcome && { outcome, summary: "Published the CI repair." };
      const claim = claimAgentRunContext(name, {
        cronRunsByJobId: new Map([["job", { nextCheckEnabled: true, result }]]),
      });
      onTestFinished(() => releaseAgentRunContext(name, claim));
      const lastToolError = { toolName: "read", error: "failed", mutatingAction: false };
      const payloads = buildPayloads({
        ...run,
        runId: name,
        assistantTexts,
        lastToolError,
      });
      expect(payloads.map((payload) => payload.text)).toEqual(
        outcome === "progress" ? [] : ["⚠️ Read failed"],
      );
    },
  );

  it("does not treat an earlier silent steered input as the current answer", () => {
    const prior = makeAgentAssistantMessage({ content: [{ type: "text", text: "NO_REPLY" }] });
    expectSingleToolErrorPayload(
      buildPayloads({
        assistantTexts: ["NO_REPLY"],
        answerSegments: [{ textEnd: 1, messageEnd: 2, finalMessageStart: 2, lastAssistant: prior }],
        lastToolError: { toolName: "read", error: "failed", mutatingAction: false },
      }),
      { title: "Read" },
    );
  });
});

describe("buildEmbeddedRunPayloads", () => {
  it.each([false, true])(
    "keeps policy notices separate from upstream recovery (local denial %s)",
    (localDenial) => {
      const lastAssistant = makeAssistant({
        content: [],
        errorMessage: "403: OAuth token refresh failed for openai: invalid_grant",
        errorCode: "model_request_policy_denied",
        ...(localDenial
          ? { diagnostics: [{ type: "model_request_policy_denied", timestamp: 0 }] }
          : {}),
      });
      const payloads = buildPayloads({
        lastAssistant,
        provider: "openai",
        rateLimitRetriesExhausted: 2,
      });
      const rateLimitMessage = "403: 429 rate limit exceeded; Retry-After: 120 seconds";
      const outcome = resolveEmbeddedRunAttemptTerminalOutcome({
        attempt: { terminal: { kind: "ok" } },
        assistant: { ...lastAssistant, errorMessage: rateLimitMessage },
      });
      if (localDenial) {
        expect({ payloads, terminalError: outcome.error }).toEqual({
          payloads: [{ text: MODEL_REQUEST_POLICY_DENIED_TEXT, isError: true }],
          terminalError: MODEL_REQUEST_POLICY_DENIED_TEXT,
        });
      } else {
        expect(outcome.error).toBe(rateLimitMessage);
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({
          text: expect.stringContaining("Your model provider needs a new login."),
          isError: true,
        });
        expect(payloads[0]?.presentation).toMatchObject({
          blocks: [{ type: "buttons", buttons: [{ label: "Sign in" }] }],
        });
      }
    },
  );

  it.each([
    { message: "429 Too Many Requests", retryAfterMs: 30_000, reason: "rate_limit", wait: 30_000 },
    { message: "429 Too Many Requests", reason: "rate_limit" },
    { message: "429 Too Many Requests; retry after 2s", retryAfterMs: null, reason: "rate_limit" },
    { message: "429 Too Many Requests", retryAfterMs: 9e15, reason: "rate_limit" },
    { message: "402 account balance exhausted", retryAfterMs: 30_000, reason: "billing" },
    { message: "401 invalid token", reason: "auth" },
    { message: "403 account has been deactivated", reason: "auth_permanent" },
  ])(
    "opts the selected terminal assistant into provider failure: $message ($retryAfterMs)",
    ({ message, retryAfterMs, reason, wait }) => {
      const nowMs = Date.parse("2026-12-03T12:00:00Z");
      const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
      onTestFinished(() => clock.mockRestore());
      const payloads = buildPayloads({
        lastAssistant: makeAssistant({ content: [], errorMessage: message, retryAfterMs }),
        provider: "fixture",
        model: "requested-model",
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.isError).toBe(true);
      expect(payloads[0]?.failure).toStrictEqual({
        provider: "fixture",
        model: "requested-model",
        failoverReason: reason,
        ...(wait === undefined ? {} : { rateLimitResetAt: nowMs + wait }),
      });
    },
  );

  it.each([
    { message: "401 Unauthorized", errorCode: "api_key_expired", text: "Your API key has expired" },
    { message: '401 {"error":{"code":"invalid_api_key","message":"Incorrect API key"}}' },
    {
      message: '403 {"error":{"type":"FreeTierError","message":"Free tier restriction"}}',
      text: "free tier only in the model provider’s own app",
    },
    { message: "529 Overloaded" },
  ])(
    "keeps an ineligible provider error on the existing path: $message",
    ({ message, errorCode, text }) => {
      const payloads = buildPayloads({
        lastAssistant: makeAssistant({ content: [], errorMessage: message, errorCode }),
        provider: "fixture",
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.failure).toBeUndefined();
      if (text) {
        expect(payloads[0]?.text).toContain(text);
      }
    },
  );

  it("does not activate an aborted, unselected or delivery-suppressed provider error", () => {
    const lastAssistant = makeAssistant({ content: [], errorMessage: "429 Too Many Requests" });
    for (const input of [
      { runAborted: true },
      { currentAssistant: null },
      { sourceReplyDeliveryState: "delivered" as const },
      { sourceReplyDeliveryState: "pending" as const },
      { didSendDeterministicApprovalPrompt: true },
    ]) {
      expect(buildPayloads({ lastAssistant, ...input }).every((payload) => !payload.failure)).toBe(
        true,
      );
    }
  });

  it.each(["selected", "earlier", "aborted"] as const)(
    "binds provider-error observations only to the selected assistant (%s)",
    (source) => {
      const assistant = makeAssistant({
        content: [],
        stopReason: "error",
        errorMessage: "400 invalid request schema",
      });
      const agentTerminal = captureAgentTerminalSnapshot({
        terminalMessage: assistant,
        reachedPromptBoundary: true,
        success: false,
        hasHookError: false,
      });
      const payloads = buildPayloads({
        lastAssistant: assistant,
        currentAssistant: source === "earlier" ? null : assistant,
        agentTerminal,
        runAborted: source === "aborted",
        isCronTrigger: true,
      });
      const outcome = resolveCronPayloadOutcome({ payloads });
      expect(outcome.hasFatalStructuredErrorPayload).toBe(true);
      expect(outcome.agentTerminal).toEqual(source === "selected" ? agentTerminal : undefined);
    },
  );

  const OVERLOADED_FALLBACK_TEXT =
    "The AI service is temporarily overloaded. Please try again in a moment.\n\nError details: Overloaded";
  const REDACTED_TEST_MODEL_FAILURE_TEXT =
    "⚠️ OpenClaw couldn't finish this reply. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow` in your terminal.";
  const errorJson =
    '{"type":"error","error":{"details":null,"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CX7DwS7tSvggaNHmefwWg"}';
  const errorJsonPretty = `{
  "type": "error",
  "error": {
    "details": null,
    "type": "overloaded_error",
    "message": "Overloaded"
  },
  "request_id": "req_011CX7DwS7tSvggaNHmefwWg"
}`;
  const expectOverloadedFallback = (payloads: ReturnType<typeof buildPayloads>) => {
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.text).toBe(OVERLOADED_FALLBACK_TEXT);
  };

  const expectNoPayloadTextContaining = (
    payloads: ReturnType<typeof buildPayloads>,
    needle: string,
  ) => {
    expect(payloads.map((payload) => payload.text ?? "").join("\n")).not.toContain(needle);
  };

  function expectSinglePayloadSummary(
    payloads: ReturnType<typeof buildPayloads>,
    expected: { text: string; isError?: boolean },
  ) {
    expectSinglePayloadText(payloads, expected.text);
    if (expected.isError === undefined) {
      expect(payloads[0]?.isError).toBeUndefined();
      return;
    }
    expect(payloads[0]?.isError).toBe(expected.isError);
  }

  it("suppresses raw API error JSON when the assistant errored", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
    });

    expectOverloadedFallback(payloads);
    expect(payloads[0]?.isError).toBe(true);
  });

  it.each(["worker", "main"])("keeps global tool-error replies owned by %s", (agentId) => {
    const config: OpenClawConfig = {
      agents: {
        entries: {
          main: { sandbox: { mode: "off" } },
          worker: { sandbox: { mode: "all" } },
        },
      },
      tools: { sandbox: { tools: { deny: ["browser"] } } },
    };
    const payloads = buildPayloads({
      agentId,
      sessionKey: "global",
      config,
      sandboxRuntime: resolvePreparedSandboxRuntimeStatus({
        cfg: config,
        agentId,
        sessionKey: "global",
        preparedSessionEntry: null,
      }),
      lastAssistant: makeAssistant({ errorMessage: "unknown tool: browser", content: [] }),
    });
    expect(payloads).toEqual([
      {
        text:
          agentId === "worker"
            ? expect.stringContaining('Tool "browser" blocked by sandbox tool policy')
            : `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: unknown tool: browser`,
        isError: true,
      },
    ]);
  });

  it("suppresses mutating tool warnings when an assistant error reply already covers the turn", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
      lastToolError: { toolName: "edit", error: "file missing" },
      sessionKey: "agent:main:telegram:direct:u123",
    });

    expectOverloadedFallback(payloads);
    expect(payloads[0]?.isError).toBe(true);
  });

  it.each([false, true])(
    "keeps approval-time tool warnings private (progress=%s)",
    (sentProgress) => {
      const payloads = buildPayloads({
        assistantTexts: [errorJson],
        lastAssistant: makeAssistant({}),
        lastToolError: { toolName: "edit", error: "file missing" },
        didSendDeterministicApprovalPrompt: true,
        sourceReplyDeliveryMode: "message_tool_only",
        didDeliverSourceReplyViaMessageTool: sentProgress,
        messagingToolSentTargets: sentProgress
          ? [{ tool: "message", provider: "telegram", to: "group:123", sourceReplyFinal: false }]
          : [],
        sessionKey: "agent:main:telegram:direct:u123",
      });

      expectSingleToolErrorPayload(payloads, {
        title: "Edit",
        absentDetail: "missing",
      });
      expect(
        payloads.some(
          (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression,
        ),
      ).toBe(false);
    },
  );

  it("suppresses pretty-printed error JSON that differs from the errorMessage", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeAssistant({ errorMessage: errorJson }),
      verboseLevel: "on",
    });

    expectOverloadedFallback(payloads);
  });

  it("suppresses raw error JSON from fallback assistant text", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({ content: [{ type: "text", text: errorJsonPretty }] }),
    });

    expectOverloadedFallback(payloads);
  });

  it.each<Parameters<typeof buildPayloads>[0] & { name: string; text: string; absent: string[] }>([
    {
      name: "does not expose provider request ids from generic internal errors",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage:
          "An error occurred while processing your request. Please include request ID req_synthetic_provider_request_001 in your message.",
      }),
      text: "The AI service returned an internal error. Please try again in a moment.",
      absent: ["request ID", "req_synthetic_provider_request_001"],
    },
    {
      name: "shows the provider's reason for unclassified assistant errors",
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "SECRET_CANARY_69737",
        content: [],
      }),
      text: `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: SECRET_CANARY_69737`,
      absent: [],
    },
    {
      name: "suppresses streamed assistant text and reasoning when the assistant errored",
      assistantTexts: ["provider error details"],
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "provider failed",
        content: [
          { type: "thinking", thinking: "partial hidden reasoning" },
          { type: "text", text: "provider error details" },
        ],
      }),
      reasoningLevel: "on",
      text: `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: provider failed`,
      absent: ["provider error details", "partial hidden reasoning"],
    },
    {
      name: "preserves the rejection message without the response envelope",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage:
          '{"type":"error","error":{"type":"invalid_request_error","message":"Invalid service_tier argument"},"private":"SECRET_CANARY_69737"}',
      }),
      text: String.raw`LLM request rejected: Invalid service\_tier argument`,
      absent: ["SECRET_CANARY_69737", "invalid_request_error"],
    },
    {
      name: "surfaces actionable numeric provider limits without replaying the raw error",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage:
          "400 max_tokens (384000) exceeds model's maximum output tokens (65536) for model deepseek-v4-flash:0731",
      }),
      text: "The reply length is set too high for this model. Lower its reply limit in the OpenClaw app settings, or choose another model.",
      absent: ["deepseek-v4-flash:0731"],
    },
    {
      name: "preserves numeric limits for non-token parameters",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage: "400 account_id (1234567890123456) exceeds maximum length (8)",
      }),
      text: String.raw`LLM request rejected: account\_id \(1234567890123456\) exceeds maximum length \(8\)`,
      absent: ["provider maximum"],
    },
    {
      name: "does not infer a token maximum from unrelated trailing digits",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage: "400 max_tokens 384000 exceeds maximum for model gpt-5",
      }),
      text: String.raw`LLM request rejected: max\_tokens 384000 exceeds maximum for model gpt\-5`,
      absent: ["provider maximum of 5"],
    },
    {
      name: "surfaces /new guidance for terminal thinking-signature replay failures",
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage:
          '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.1: Invalid `signature` in `thinking` block"}}',
        content: [],
      }),
      text: "Session history or replay state is invalid. Use /new to start a fresh session and try again.",
      absent: [],
    },
    {
      name: "uses structured provider details for model-not-found reply payloads",
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "400 Param Incorrect",
        errorCode: "400",
        errorBody:
          '{"code":"400","message":"Param Incorrect","param":"Not supported model some-model-id"}',
        content: [],
      }),
      text: "This model was not found. Choose another model in the OpenClaw app.",
      absent: ["some-model-id", "Param Incorrect"],
    },
    {
      name: "normalizes escaped structured rejection messages",
      lastAssistant: makeAssistantMessageFixture({
        errorMessage:
          '{"type":"error","error":{"type":"invalid_request_error","message":"SECRET\\nCANARY_69737"}}',
      }),
      text: String.raw`LLM request rejected: SECRET CANARY\_69737`,
      absent: ["invalid_request_error"],
    },
    {
      name: "surfaces OpenAI model capacity errors instead of generic empty-response copy",
      lastAssistant: makeAssistant({
        errorMessage: "Selected model is at capacity. Please try a different model.",
        content: [],
      }),
      text: "⚠️ Selected model is at capacity. Try a different model, or wait and retry.\n\nError details: Selected model is at capacity. Please try a different model.",
      absent: [],
    },
    {
      name: "suppresses aborted assistant partial text and surfaces a clean timeout error",
      runAborted: true,
      assistantTexts: [
        "Need answer concise mention not fully E2E tested tomorrow.\n[[reply_to_current]] Final draft",
      ],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "request timed out",
        content: [
          {
            type: "text",
            text: "Need answer concise mention not fully E2E tested tomorrow.\n[[reply_to_current]] Final draft",
          },
        ],
      }),
      text: "LLM request timed out.\n\nError details: Timeout stage and duration were not reported.",
      absent: ["Need answer concise", "[[reply_to_current]]"],
    },
    {
      name: "shows the provider's reason for aborted assistant errors",
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "SECRET_CANARY_69737",
        content: [],
      }),
      text: `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: SECRET_CANARY_69737`,
      absent: [],
    },
    {
      name: "suppresses aborted assistant reasoning text as well as partial answer text",
      runAborted: true,
      assistantTexts: ["partial answer that should not leak"],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "request timed out",
        content: [
          { type: "thinking", thinking: "partial hidden reasoning" },
          { type: "text", text: "partial answer that should not leak" },
        ],
      }),
      reasoningLevel: "on",
      text: "LLM request timed out.\n\nError details: Timeout stage and duration were not reported.",
      absent: ["partial hidden reasoning", "partial answer that should not leak"],
    },
  ])("$name", ({ name: _name, text, absent, ...params }) => {
    const payloads = buildPayloads(params);
    expectSinglePayloadSummary(payloads, { text, isError: true });
    for (const needle of absent) {
      expectNoPayloadTextContaining(payloads, needle);
    }
  });

  it.each([false, true])("surfaces a terminal error with a progress send: %s", (sentProgress) => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "SECRET_PROGRESS_FAILURE",
        content: [],
      }),
      didSendViaMessagingTool: sentProgress,
      didDeliverSourceReplyViaMessageTool: sentProgress,
      messagingToolSentTargets: sentProgress
        ? [{ tool: "message", provider: "discord", to: "channel:C1", sourceReplyFinal: false }]
        : [],
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expectSinglePayloadSummary(payloads, {
      text: `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: SECRET_PROGRESS_FAILURE`,
      isError: true,
    });
    const payload = payloads[0];
    if (!payload) {
      throw new Error("Expected a terminal error reply");
    }
    expect(getReplyPayloadMetadata(payload)).toMatchObject({
      deliverDespiteSourceReplySuppression: true,
    });
  });

  it.each(
    [true, undefined].flatMap((sourceReplyFinal) =>
      ([undefined, "delivered"] as const).map((sourceReplyDeliveryState) => ({
        sourceReplyFinal,
        sourceReplyDeliveryState,
      })),
    ),
  )(
    "keeps terminal errors suppressed after a completed message-tool reply (final=$sourceReplyFinal, canonical=$sourceReplyDeliveryState)",
    ({ sourceReplyFinal, sourceReplyDeliveryState }) => {
      const payloads = buildPayloads({
        lastAssistant: makeAssistant({
          stopReason: "error",
          errorMessage: "SECRET_POST_FINAL_FAILURE",
          content: [],
        }),
        didSendViaMessagingTool: true,
        didDeliverSourceReplyViaMessageTool: true,
        sourceReplyDeliveryState,
        messagingToolSentTargets: [
          {
            tool: "message",
            provider: "discord",
            to: "channel:C1",
            sourceReplyFinal,
          },
        ],
        sourceReplyDeliveryMode: "message_tool_only",
      });

      expect(payloads).toEqual([]);
    },
  );

  it.each(
    (["pending", "delivered"] as const).flatMap((earlierDelivery) =>
      (["pending", "missing"] as const).map((currentDelivery) => ({
        earlierDelivery,
        currentDelivery,
      })),
    ),
  )(
    "scopes error recovery to current custody ($earlierDelivery then $currentDelivery)",
    ({ earlierDelivery, currentDelivery }) => {
      const earlier = makeAgentAssistantMessage({
        content: [{ type: "text", text: "Do not repeat the completed answer." }],
      });
      const payloads = buildPayloads({
        sourceReplyDeliveryMode: "automatic",
        sourceReplyDeliveryState: currentDelivery,
        didDeliverSourceReplyViaMessageTool: false,
        assistantTexts: ["Do not repeat the completed answer."],
        answerSegments: [
          {
            textEnd: 1,
            messageEnd: 1,
            finalMessageStart: 1,
            lastAssistant: earlier,
            sourceReplyDeliveryState: earlierDelivery,
          },
        ],
        messagingToolSourceReplyPayloads:
          earlierDelivery === "delivered"
            ? [{ text: "Completed answer.", sourceReplyFinal: true }]
            : [],
        lastAssistant: makeAssistant({
          stopReason: "error",
          content: [],
          errorMessage: "Current input failed.",
        }),
      });
      expect(payloads).toEqual([
        ...(earlierDelivery === "delivered"
          ? [expect.objectContaining({ text: "Completed answer." })]
          : []),
        ...(currentDelivery === "missing"
          ? [
              expect.objectContaining({
                text: `${REDACTED_TEST_MODEL_FAILURE_TEXT}\n\nError details: Current input failed.`,
                isError: true,
              }),
            ]
          : []),
      ]);
    },
  );

  it.each(["request timed out", "LLM request timed out."])(
    "defers assistant timeout %j to its terminal owner without changing tool-warning policy",
    (errorMessage) => {
      const payloads = buildPayloads({
        deferAssistantTimeoutError: true,
        runAborted: true,
        assistantTexts: [],
        lastAssistant: makeAssistant({
          stopReason: "aborted",
          errorMessage,
          content: [],
        }),
        lastToolError: {
          toolName: "exec",
          error: "command exited with code 1",
          middlewareError: true,
        },
      });

      expect(payloads).toEqual([]);
    },
  );

  it.each([
    {
      label: "connection failures",
      rawError: "connect ECONNREFUSED 127.0.0.1:443",
      visibleError: "Couldn't connect to the AI service",
    },
    {
      label: "authentication refresh timeouts",
      rawError:
        'OAuth refresh call "refreshProviderOAuthCredentialWithPlugin(openai)" exceeded hard timeout (120000ms)',
      visibleError: "Signing in took too long",
    },
  ])(
    "preserves $label while terminal timeout handling is deferred",
    ({ rawError, visibleError }) => {
      const payloads = buildPayloads({
        deferAssistantTimeoutError: true,
        runAborted: true,
        assistantTexts: [],
        lastAssistant: makeAssistant({
          stopReason: "aborted",
          errorMessage: rawError,
          content: [],
        }),
      });

      expect(payloads).toEqual([{ text: expect.stringContaining(visibleError), isError: true }]);
    },
  );

  it("preserves aborted-without-error behavior without adding a generic error payload", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: undefined,
        content: [],
      }),
    });

    expect(payloads).toHaveLength(0);
  });

  it("does not replay a stale previous assistant when an aborted run has no new text", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: "Previous completed assistant reply" }],
      }),
    });

    expect(payloads).toHaveLength(0);
  });

  it("includes provider and model context for billing errors", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        model: "claude-3-5-sonnet",
        errorMessage: "insufficient credits",
        content: [{ type: "text", text: "insufficient credits" }],
      }),
      provider: "Anthropic",
      model: "claude-3-5-sonnet",
    });

    expectSinglePayloadSummary(payloads, {
      text: `${formatBillingErrorMessage("Anthropic", "claude-3-5-sonnet")}\n\nError details: insufficient credits`,
      isError: true,
    });
  });

  it("does not emit a synthetic billing error for successful turns with stale errorMessage", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: "insufficient credits for embedding model",
        content: [{ type: "text", text: "Handle payment required errors in your API." }],
      }),
    });

    expectSinglePayloadText(payloads, "Handle payment required errors in your API.");
  });

  it("suppresses raw error JSON even when errorMessage is missing", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeAssistant({ errorMessage: undefined }),
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.isError).toBe(true);
    expectNoPayloadTextContaining(payloads, "request_id");
  });

  it("does not suppress error-shaped JSON when the assistant did not error", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: errorJsonPretty }],
      }),
    });

    expectSinglePayloadText(payloads, errorJsonPretty.trim());
  });
});
