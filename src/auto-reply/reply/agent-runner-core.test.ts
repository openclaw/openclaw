import { expect, it, onTestFinished } from "vitest";
import { coerceToFailoverError } from "../../agents/failover-error.js";
import {
  AUTH_PROFILE_COOLDOWN_ERROR_CODE,
  CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
  FailoverError,
  MODEL_CHAT_UNSUPPORTED_TEXT,
} from "../../agents/failover/error.js";
import { appendFailedCandidateAttempt } from "../../agents/model-fallback-attempt.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
} from "../../agents/model-fallback.types.js";
import { resolveReplyCompletion } from "../../agents/reply-completion.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveFallbackTransition } from "../fallback-state.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import {
  buildSilentFallbackFailurePayload,
  handleReplyAgentRunError,
  resolveReplyRunDeliveryContext,
} from "./agent-runner-core.js";
import { createTestReplyOperation } from "./reply-run-registry.test-helpers.js";

function runError(
  error: unknown,
  overrides: Partial<Parameters<typeof handleReplyAgentRunError>[1]> = {},
  restart = false,
) {
  const replyOperation = createTestReplyOperation({
    sessionKey: "agent:main:core-error",
    sessionId: "core-error",
  });
  if (restart) {
    replyOperation.abortForRestart();
  }
  onTestFinished(() => replyOperation.complete());
  return handleReplyAgentRunError(error, {
    resolveVisibleReplyDelivery: async () => false,

    replyExpectation: "required",
    replyOperation,
    resolvedVerboseLevel: "off",
    returnWithQueuedFollowupDrain: (value) => value,
    sessionCtx: {},
    ...overrides,
  });
}

it("ends shutdown quietly with an already aborted operation", async () => {
  expect(await runError(new GatewayDrainingError(), {}, true)).toEqual({});
});

it("ends a live restart refusal quietly before the operation is aborted", async () => {
  onTestFinished(resetGatewayWorkAdmission);
  markGatewayRestartDraining();
  expect(await runError(new GatewayDrainingError())).toEqual({});
});

it("reports a stale drain refusal when no restart owns the operation", async () => {
  expect(await runError(new GatewayDrainingError())).toMatchObject({
    isError: true,
    text: "⚠️ Gateway is restarting. Please wait a few seconds and try again.",
  });
});

it.each([false, true])(
  "keeps setup failures retryable only before durable acceptance (%s)",
  async (accepted) => {
    const failure = new Error("ENOSPC: turn preparation failed");
    const reply = runError(failure, { userTurnAccepted: accepted });
    if (accepted) {
      await expect(reply).resolves.toMatchObject({
        isError: true,
        text: expect.not.stringContaining(SILENT_REPLY_TOKEN),
      });
    } else {
      await expect(reply).rejects.toBe(failure);
    }
  },
);

it.each([
  {
    name: "string message topic",
    sessionKey: "agent:main:telegram:direct:12345:thread:12345:99",
    channel: "telegram",
    messageThreadId: "99",
    threadId: "99",
  },
  {
    name: "channel session identity fallback",
    sessionKey: "agent:main:telegram:direct:12345:thread:12345:99",
    channel: "telegram",
    threadId: "12345:99",
  },
  {
    name: "web reply in a Telegram direct topic",
    sessionKey: "agent:main:telegram:direct:12345:thread:12345:99",
    channel: "webchat",
    threadId: undefined,
  },
  {
    name: "web reply in a Slack thread",
    sessionKey: "agent:main:slack:channel:C123:thread:1735000000.000001",
    channel: "webchat",
    threadId: undefined,
  },
])("routes the $name", ({ sessionKey, channel, messageThreadId, threadId }) => {
  const to = channel === "webchat" ? sessionKey : "telegram:12345";
  expect(
    resolveReplyRunDeliveryContext({
      cfg: {},
      sessionCtx: {
        Provider: channel,
        OriginatingChannel: channel,
        OriginatingTo: to,
        AccountId: "work",
        MessageThreadId: messageThreadId,
        SessionKey: sessionKey,
      },
      sessionKey,
    }),
  ).toEqual({
    channel,
    to,
    accountId: "work",
    threadId,
  });
});

it("keeps a sessions_send reply in the saved Slack thread", () => {
  const sessionKey = "agent:main:slack:channel:C123:thread:1735000000.000001";
  const route = {
    channel: "slack",
    to: "channel:C123",
    accountId: "work",
    threadId: "1735000000.000001",
  };
  expect(
    resolveReplyRunDeliveryContext({
      cfg: {},
      sessionCtx: {
        Provider: "webchat",
        OriginatingChannel: "webchat",
        OriginatingTo: sessionKey,
        InputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
        SessionKey: sessionKey,
      },
      sessionEntry: {
        sessionId: "slack-handoff",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({ context: route }),
      },
      sessionKey,
    }),
  ).toEqual(route);
});
const transition = resolveFallbackTransition({
  selectedProvider: "openai",
  selectedModel: "primary-model",
  activeProvider: "anthropic",
  activeModel: "fallback-model",
  attempts: [],
});
function fallbackPayload(
  fallbackFailureKnown: boolean,
  fallbackAttempts: Parameters<
    typeof buildSilentFallbackFailurePayload
  >[0]["fallbackAttempts"] = [],
) {
  return buildSilentFallbackFailurePayload({
    fallbackTransition: transition,
    fallbackFailureKnown,
    fallbackAttempts,
    cfg: fallbackFailureKnown ? { agents: { defaults: { silentReply: { group: "allow" } } } } : {},
    completion: resolveReplyCompletion("required", "empty"),
  });
}

const selected = { provider: "openai", model: "primary-model" };
const unconfirmed = "OpenClaw couldn’t confirm a usable reply from openai/primary-model.";
function recordSelectedAttempt(error: Error) {
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({
    attempts,
    candidate: selected,
    error: coerceToFailoverError(error, selected) ?? error,
  });
  const attempt = attempts[0]!;
  return { ...attempt, reason: attempt.reason ?? "unknown" } as const;
}

const overload = recordSelectedAttempt(Object.assign(new Error("529 Overloaded"), { status: 529 }));
const skipped = {
  ...selected,
  reason: "rate_limit",
  error: "In cooldown",
  code: MODEL_FALLBACK_SKIPPED_CODE,
} as const;
it.each([
  { label: "no attempt recorded", attempts: [], summary: unconfirmed },
  {
    label: "confirmed overload",
    attempts: [overload],
    summary: "The provider reported that openai/primary-model was too busy to respond.",
  },
  { label: "skipped model", attempts: [skipped], summary: unconfirmed },
  {
    label: "local overload cooldown",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("Auth profile is temporarily unavailable", {
          ...selected,
          reason: "overloaded",
          code: AUTH_PROFILE_COOLDOWN_ERROR_CODE,
          status: 503,
        }),
      ),
    ],
    summary: unconfirmed,
  },
  {
    label: "CLI host memory refusal without provider response",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("Host memory is too low for another CLI live session.", {
          ...selected,
          reason: "overloaded",
          code: CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
        }),
      ),
    ],
    summary: unconfirmed,
  },
  {
    label: "CLI session capacity refusal without provider response",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("Too many CLI live sessions are active.", {
          ...selected,
          reason: "overloaded",
          code: CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
        }),
      ),
    ],
    summary: unconfirmed,
  },
  { label: "skip and attempted overload", attempts: [skipped, overload], summary: unconfirmed },
  {
    label: "529 mixed with ambiguous overload",
    attempts: [overload, { ...overload, status: 503, error: "503 Service unavailable" }],
    summary: unconfirmed,
  },
  {
    label: "overload and timeout",
    attempts: [overload, { ...selected, reason: "timeout", error: "Timed out" }],
    summary: unconfirmed,
  },
  {
    label: "local format refusal without provider response",
    attempts: [
      recordSelectedAttempt(
        new FailoverError(MODEL_CHAT_UNSUPPORTED_TEXT, {
          ...selected,
          reason: "format",
          code: "model_chat_unsupported",
        }),
      ),
    ],
    summary: unconfirmed,
  },
  {
    label: "CLI empty output without provider diagnostic",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("CLI backend returned an empty response.", {
          ...selected,
          reason: "empty_response",
        }),
      ),
    ],
    summary: unconfirmed,
  },
  {
    label: "provider format diagnostic",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("Invalid provider response format", {
          ...selected,
          reason: "format",
          rawError: "400 Invalid provider response format",
        }),
      ),
    ],
    summary: unconfirmed,
  },
  {
    label: "empty output with diagnostic text",
    attempts: [
      recordSelectedAttempt(
        new FailoverError("Run returned no content", {
          ...selected,
          reason: "empty_response",
          rawError: "Run returned no content",
        }),
      ),
    ],
    summary: unconfirmed,
  },
] as const)("reports missing backup output after $label", ({ attempts, summary }) => {
  const payload = fallbackPayload(true, attempts);
  expect(payload?.isError).toBe(true);
  expect(payload?.text).toBe(
    `⚠️ ${summary} The backup model anthropic/fallback-model returned no visible reply.`,
  );
  expect(getReplyPayloadMetadata(payload ?? {})?.deliverDespiteSourceReplySuppression).toBe(true);
});

it("requires an active failed fallback", () => {
  expect(fallbackPayload(false)).toBeUndefined();
});
