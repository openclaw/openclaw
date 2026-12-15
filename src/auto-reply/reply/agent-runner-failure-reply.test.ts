import { describe, expect, it } from "vitest";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
import { AgentRunTerminalNoticeError } from "../../agents/agent-run-terminal-notice-error.js";
import { createCliExitFailoverError } from "../../agents/cli-runner/exit-error.js";
import { coerceToFailoverError, FailoverError } from "../../agents/failover-error.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../../agents/failover/error.js";
import { ContextPreparationTimeoutError } from "../../agents/failover/local-preparation-error.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import { GENERIC_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../../agents/model-fallback-attempt.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelFallbackRouteOrigin,
} from "../../agents/model-fallback.types.js";
import {
  apiKey,
  authProvider,
  authStore,
  platformModel,
  profilePlan,
  setProfileCooldown,
} from "../../agents/runtime-plan/auth-fixtures.test-support.js";
import { resolvePreparedRuntimeAuthAttempts } from "../../agents/runtime-plan/resolve-auth.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { ProviderAuthFailure } from "../../plugins/provider-auth-failure.js";
import { SkillResourceDeliveryLimitError } from "../../skills/runtime/resource-delivery-error.js";
import { SkillLibraryError } from "../../skills/skill-library-error.js";
import type { TemplateContext } from "../templating.js";
import {
  buildExternalRunFailureReply,
  buildKnownAgentRunFailureReplyPayload,
  buildPreflightCompactionFailureText,
  resolveReplyFailureSummary,
} from "./agent-runner-failure-reply.js";

const genericFailure = { text: GENERIC_EXTERNAL_RUN_FAILURE_TEXT, isGenericRunnerFailure: true };
const directContext: TemplateContext = {
  Provider: "discord",
  Surface: "discord",
  ChatType: "direct",
};
const externalReply = (error: Error) =>
  buildExternalRunFailureReply({ message: error.message, error });
const knownReply = (err: unknown, sessionCtx: TemplateContext = directContext) =>
  buildKnownAgentRunFailureReplyPayload({ err, sessionCtx, resolvedVerboseLevel: "off" });

it("offers private login recovery in a Telegram group after Claude Code reports revoked OAuth", () => {
  const error = createCliExitFailoverError({
    context: { provider: "claude-cli", model: "claude-opus-5-5" },
    candidates: [
      "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
    ],
    retryEmptyFailure: false,
  });

  expect(
    knownReply(error, { Provider: "telegram", Surface: "telegram", ChatType: "group" }),
  ).toMatchObject({
    text: "⚠️ Your model provider needs a new login. Send /login from a private chat or the OpenClaw app.",
    isError: true,
  });
  expect(error).toMatchObject({ reason: "auth", status: 401 });
});

it("shows unshrinkable request guidance without verbose diagnostics", () => {
  const reason =
    "The estimated foreground request budget still exceeds the 32768-token model window " +
    "(fixed instructions and tools: 40000; pending input: 10; retained history: 20). " +
    "No further history compaction can make this request fit. Use /context detail to reduce fixed context, shorten the request, or select a larger-context model.";
  expect(
    buildPreflightCompactionFailureText(`Preflight compaction required but failed: ${reason}`),
  ).toBe(`⚠️ ${reason}`);
});

it("keeps wrapped skill delivery-limit guidance visible without diagnostics", () => {
  const limit = new SkillResourceDeliveryLimitError();
  const error = new Error("private-diagnostic-canary", { cause: limit });
  const reply = externalReply(error);
  expect(reply).toEqual({
    text: "⚠️ Selected skill resources exceed the 8 MiB delivery limit. Select fewer skills, then try again.",
    isGenericRunnerFailure: false,
  });
  expect(
    knownReply(error, { Provider: "webchat", Surface: "webchat", ChatType: "direct" }),
  ).toMatchObject({ text: reply.text, isError: true });
});

it("shows a trusted terminal notice in Control UI and chat without diagnostics", () => {
  const notice = "⚠️ Exec failed: invalid arguments";
  const error = new Error(notice, { cause: new AgentRunTerminalNoticeError(notice) });
  for (const options of [{}, { shouldSurfaceToControlUi: true }]) {
    expect(buildExternalRunFailureReply({ message: notice, error }, options)).toEqual({
      text: notice,
      isGenericRunnerFailure: false,
    });
  }
  expect(
    externalReply(Object.assign(new Error(notice), { name: "AgentRunTerminalNoticeError" })),
  ).toEqual(genericFailure);
});

it.each([
  Object.assign(new Error("private-diagnostic-canary"), {
    name: "SkillResourceDeliveryLimitError",
  }),
  new SkillLibraryError("INVALID_BUNDLE", "private-skill-path-canary"),
  Object.assign(new Error("private-diagnostic-canary"), {
    userMessage: "untrusted-public-canary",
  }),
  new Error(
    "provider detail quoted: Codex execution node disconnected; start a fresh attempt. (execution node failed)",
  ),
])("does not expose untrusted skill, userMessage, or embedded recovery details: %s", (error) => {
  expect(externalReply(error)).toEqual(genericFailure);
});

it("shows a harness's typed sign-in detail when an auth failure has no fallback", () => {
  const providerDetail =
    "Antigravity needs its Google account verified before it can answer. For now, choose another model.";
  const harnessError = new Error(
    "Google Antigravity needs Google account verification (HTTP 403).",
    {
      cause: new ProviderAuthFailure("provider_unavailable", { providerDetail }),
    },
  );
  const error = coerceToFailoverError(harnessError, { provider: "acp-antigravity" });
  expect(error?.reason).toBe("auth");
  expect(externalReply(error as Error)).toEqual({
    text: `⚠️ ${providerDetail} Please try again in a few minutes.`,
    isGenericRunnerFailure: false,
  });
});

it("uses typed runtime guidance without exposing the private diagnostic", () => {
  const error = Object.assign(new Error("private runtime diagnostic"), {
    code: "codex_node_disconnected",
    name: "CodexNodeExecServerDisconnectedError",
  });
  expect(externalReply(error)).toEqual({
    text: "⚠️ Codex execution node disconnected. Start a fresh attempt.",
    isGenericRunnerFailure: false,
  });
});

it("does not trust provider codes as runtime coordination provenance", () => {
  const error = new FailoverError("private provider diagnostic", {
    code: "codex_node_disconnected",
    provider: "private-provider",
    reason: "server_error",
    status: 500,
  });
  expect(externalReply(error)).toEqual({
    text: "⚠️ The AI service is having trouble. Please try again in a moment.",
    isGenericRunnerFailure: false,
  });
});

it("uses preserved format diagnostics without exposing raw details", () => {
  const message = "safe summary";
  const error = new FailoverError(message, {
    reason: "format",
    rawError: "Invalid session transcript entry: message PRIVATE_CANARY",
  });

  const reply = buildExternalRunFailureReply({ message, error });
  expect(reply.isGenericRunnerFailure).toBe(false);
  expect(reply.text).not.toContain("PRIVATE_CANARY");
});

it.each([true, undefined] as const)(
  "promotes curated preflight guidance only with an explicit title opt-in: %s",
  (summaryAsTitle) => {
    const userMessage =
      "The previous conversation process did not confirm shutdown; the conversation was preserved. Wait a moment, then try again in this conversation.";
    const error = new AgentHarnessPreflightError("PRIVATE_PREFLIGHT_CANARY", {
      userMessage,
      summaryAsTitle,
    });
    const reply = externalReply(error);
    expect(reply).toEqual({
      text: userMessage,
      isGenericRunnerFailure: false,
      ...(summaryAsTitle ? { summaryAsTitle: true } : {}),
    });
    expect(JSON.stringify(reply)).not.toContain("PRIVATE_PREFLIGHT_CANARY");
  },
);

it("keeps overloaded preflight diagnostics verbose-gated", () => {
  const message = `529 overloaded; reconnect before continuing. diagnostic-canary ${"x".repeat(1500)}`;
  const input = {
    message,
    error: new AgentHarnessPreflightError(message, {
      cause: new FailoverError("provider diagnostic", { reason: "overloaded", status: 529 }),
    }),
  };
  expect(
    knownReply(input.error, { Provider: "discord", Surface: "discord", ChatType: "group" }),
  ).toBeUndefined();
  expect(buildExternalRunFailureReply(input)).toEqual(genericFailure);
  const verbose = buildExternalRunFailureReply(input, { includeDetails: true });
  expect(verbose.isGenericRunnerFailure).toBe(true);
  expect(verbose.text).toContain("reconnect before continuing");
  expect(verbose.text).toContain("diagnostic-canary");
  expect(verbose.text).not.toContain("x".repeat(1500));
});

it.each([
  {
    error: new WorkerTaskError("worker task timed out", "timeout"),
    text: "A local worker task timed out. Please try again.",
  },
  {
    error: new ContextPreparationTimeoutError(new WorkerTaskError("private-canary", "timeout")),
    text: "Context preparation timed out locally. Please try again. If this persists, check Gateway logs for slow context reads.",
  },
])("preserves local stage guidance without exposing diagnostics: $text", ({ error, text }) => {
  const wrapped = new Error("private-wrapper-canary", { cause: error });
  expect(externalReply(wrapped)).toEqual({ text, isGenericRunnerFailure: false });
  expect(
    knownReply(wrapped, { Provider: "telegram", Surface: "telegram", ChatType: "direct" }),
  ).toMatchObject({ text, isError: true });
});

const promptSizeGuidance =
  "⚠️ The provider rejected this request because the prompt exceeds its per-request limit. Shorten the prompt and try again, or choose a model with a larger limit.";

it("preserves transport guidance in a terminal timeout-bucket reply", () => {
  const error = new FailoverError("Sanitized provider failure", {
    rawError: "private-canary",
    code: "ECONNREFUSED",
    reason: "timeout",
    status: 408,
    provider: "external",
    model: "local-model",
  });
  const payload = knownReply(error);

  expect(payload?.isError).toBe(true);
  expect(payload?.text).toContain("Couldn't connect to the AI service.");
  expect(payload?.text).toContain(
    "Check the conversation for any completed work before trying again.",
  );
  expect(payload?.text).not.toMatch(/took too long|private-canary|Sanitized provider failure/);
});

const groupCtx = { ...directContext, ChatType: "group" } as TemplateContext;
const diagnostic = (provider: string, model: string) =>
  `Auth profile "${provider}:alice-team-plan" is temporarily unavailable for ${provider}/${model}.`;
const cooldownFacts = (provider: string, model: string) => ({
  reason: "rate_limit" as const,
  code: AUTH_PROFILE_COOLDOWN_ERROR_CODE,
  provider,
  model,
});
const cooldown = (provider: string, model: string) =>
  new FailoverError(diagnostic(provider, model), {
    ...cooldownFacts(provider, model),
    profileId: `${provider}:alice-team-plan`,
  });
const chained = (provider: string, model: string) =>
  new FailoverError(`All models failed (1): ${provider}/${model}: ${diagnostic(provider, model)}`, {
    reason: "rate_limit",
    attempts: [
      {
        ...cooldownFacts(provider, model),
        error: diagnostic(provider, model),
      },
    ],
  });

it.each([
  ["direct OpenAI", cooldown("openai", "gpt-5.5")],
  ["fallback OpenAI", chained("openai", "gpt-5.5")],
  ["fallback with a hint-shaped label", chained("xai", "grok-4")],
])("keeps the saved-login label out of %s replies", (_name, err) => {
  expect(knownReply(err, groupCtx)?.text).toBe(
    "⚠️ The AI service needs a short break. Please try again in a few minutes.",
  );
});

it("still forwards provider-authored usage-limit guidance", () => {
  const hint = "You've hit your usage limit. Try again in 3 hours.";
  expect(
    knownReply(
      new FailoverError("All models failed (1)", {
        reason: "rate_limit",
        attempts: [{ provider: "openai", model: "gpt-5.5", reason: "rate_limit", error: hint }],
      }),
      groupCtx,
    )?.text,
  ).toBe(`⚠️ ${hint}`);
});
describe.each(["openai", "fixture-proxy"])("%s channel failure diagnostics", (provider) => {
  it("removes consecutive timed advice while keeping each explanation", () => {
    const text = knownReply(
      new FailoverError("Rate-limit recovery is disabled", {
        provider,
        model: "fixture",
        reason: "rate_limit",
        status: 429,
        rateLimitRetriesExhausted: 0,
        rawError:
          "429 Please try again after 30 seconds. Tokens per minute exhausted. Please retry after 2 minutes. Capacity remains limited. Try again in 1 hour.",
      }),
    )?.text?.replaceAll("\\", "");
    const detail = text?.split("\n\nProvider detail: ")[1];
    expect(detail).toContain("Tokens per minute exhausted.");
    expect(detail).toContain("Capacity remains limited.");
    expect(detail).not.toMatch(/try again|retry|30 seconds|2 minutes|1 hour/iu);
  });

  it.each([false, true])("decodes a Google Interactions envelope (projected=%s)", (projected) => {
    const reason = "Tokens per minute exhausted for the requested model.";
    const upstream = `Google Interactions API error HTTP 429: ${JSON.stringify({
      error: { code: 429, status: "RESOURCE_EXHAUSTED", message: reason },
      request_id: "req_google",
    })}`;
    const rawError = projected
      ? projectProviderError(Object.assign(new Error(upstream), { status: 429 })).errorMessage
      : upstream;
    const text = knownReply(
      new FailoverError("Rate limited", {
        provider,
        model: "fixture",
        reason: "rate_limit",
        rawError,
      }),
    )?.text?.replaceAll("\\", "");
    const detail = text?.split("\n\nProvider detail: ")[1];
    expect(detail).toContain("HTTP 429");
    expect(detail).toContain(reason);
    expect(detail).toContain("Request ID: req_google");
    expect(detail).not.toMatch(/\{|\}|Google Interactions API error/u);
  });

  it.each([
    "Tue, 15 Dec 2026 10:00:00 GMT",
    "Tuesday, 15-Dec-26 10:00:00 GMT",
    "Tue Dec 15 10:00:00 2026",
  ])("removes date-based advice without removing the reasons: %s", (date) => {
    const text = knownReply(
      new FailoverError("Rate-limit recovery is disabled", {
        provider,
        model: "fixture",
        reason: "rate_limit",
        status: 429,
        rateLimitRetriesExhausted: 0,
        rawError: `429 Retry-After: ${date}. Tokens per minute exhausted. Please try again after ${date}. Capacity remains limited.`,
      }),
    )?.text?.replaceAll("\\", "");
    const detail = text?.split("\n\nProvider detail: ")[1];
    expect(detail).toContain("Tokens per minute exhausted.");
    expect(detail).toContain("Capacity remains limited.");
    expect(detail).not.toContain(date);
    expect(detail).not.toMatch(/retry|try again/iu);
  });

  it.each(["in", "after"])("keeps the reason after timed retry advice (%s)", (preposition) => {
    const text = knownReply(
      new FailoverError("Rate-limit recovery is disabled", {
        provider,
        model: "fixture",
        reason: "rate_limit",
        status: 429,
        rateLimitRetriesExhausted: 0,
        rawError: `429 Please try again ${preposition} 30 seconds. Tokens per minute quota exhausted.`,
      }),
    )?.text?.replaceAll("\\", "");
    expect(text).toContain("Tokens per minute quota exhausted.");
    expect(text?.split("\n\nProvider detail: ")[1]).not.toContain("30 seconds");
  });

  it.each([
    {
      reason: "format" as const,
      status: 400,
      code: "openclaw_unsupported_service_tier",
      message: "fixture does not support Ultrafast. Choose a supported speed.",
    },
    {
      reason: "timeout" as const,
      status: 408,
      code: "ETIMEDOUT",
      message: "Request timed out after 120s without a response.",
    },
  ])("does not invent an HTTP response for $code", ({ reason, status, code, message }) => {
    const text = knownReply(
      new FailoverError(message, {
        provider,
        model: "fixture",
        reason,
        status,
        code,
        rawError: message,
      }),
    )?.text?.replaceAll("\\", "");
    expect(text).toContain(message);
    expect(text).toContain(code);
    expect(text).not.toMatch(/\bHTTP \d{3}\b/u);
    if (code === "openclaw_unsupported_service_tier") {
      expect(text).toContain("/fast off");
      expect(text).not.toMatch(/\/new|new conversation|service rejected/iu);
    }
  });

  it.each(
    ["1 day", "0.5 days", "1 msec", "30 seconds", "Infinity milliseconds"].flatMap((delay) =>
      ["in", "after"].map((preposition) => ({ delay, preposition })),
    ),
  )(
    "does not repeat timed retry advice after recovery is disabled: $preposition $delay",
    ({ delay, preposition }) => {
      const payload = knownReply(
        new FailoverError("Rate-limit recovery is disabled", {
          provider,
          model: "fixture",
          reason: "rate_limit",
          status: 429,
          rateLimitRetriesExhausted: 0,
          rawError: `429 rate limit exceeded. Please try again ${preposition} ${delay}.`,
        }),
      );
      expect(payload?.text).toMatch(/rate.limit recovery is disabled|is rate-limited/iu);
      expect(payload?.text).toContain("rate limit exceeded");
      expect(payload?.text?.split("\n\nProvider detail: ")[1]).not.toContain(delay);
    },
  );

  it("keeps the blank-output cause instead of publishing an internal tool-stream limit", () => {
    const payload = knownReply(
      new FailoverError("The model returned only blank output in a tool call", {
        provider,
        model: "fixture",
        reason: "format",
        code: "degenerate_output",
        rawError: "Tool-call argument stream exceeded its size limit",
      }),
    );
    expect(payload?.text).toContain("returned only blank output");
    expect(payload?.text?.replaceAll("\\", "")).toContain(`${provider}/fixture`);
    expect(payload?.text).not.toContain("Tool-call argument stream exceeded");
  });

  it.each([
    {},
    { Provider: "cron", Surface: "cron" },
    { ChatType: "group" },
    { ChatType: "channel" },
  ])("shows the redacted failure reason to every audience: %j", (sessionCtx) => {
    const error = new FailoverError("Temporarily unavailable", {
      provider,
      model: "fixture",
      reason: "server_error",
      status: 503,
      rawError:
        "503 capacity exhausted for account_id: acct-fixture, organization org-fixture. Contact person@example.test. https://fixture.invalid/?token=private-canary",
    });
    const text = knownReply(error, sessionCtx)?.text?.replaceAll("\\", "");
    expect(text).toContain(`${provider}/fixture`);
    expect(text).toContain("HTTP 503");
    expect(text).toContain("capacity exhausted");
    expect(text).not.toMatch(/acct-fixture|org-fixture|person@example\.test|private-canary/u);
  });

  it.each([
    ["rate_limit", 429, "rate_limit_exceeded", "Token rate limit exceeded"],
    ["server_error", 503, "server_error", "Temporarily unavailable"],
    ["timeout", undefined, "ETIMEDOUT", "Connection timed out before any response"],
    ["format", 200, undefined, "Returned HTTP 200 with an empty stream"],
    [
      "format",
      undefined,
      "openclaw_unsupported_service_tier",
      "fixture does not support Ultrafast. Choose a supported speed.",
    ],
    ["timeout", undefined, "ECONNRESET", "Connection closed before any response event"],
    ["server_error", 502, undefined, "empty error response body"],
  ] as const)("shows %s without exposing a token-bearing URL", (reason, status, code, message) => {
    const model = "fixture";
    const rawError =
      [status, message, "https://fixture.invalid/path?token=private-canary"]
        .filter(Boolean)
        .join(" ") + "; request ID: req_channel";
    const text = knownReply(
      new FailoverError(message, { provider, model, reason, status, code, rawError }),
    )?.text;
    expect(text?.replaceAll("\\", "")).toContain(`${provider}/${model}`);
    expect(text?.replaceAll("\\", "")).toContain(message);
    if (status !== undefined) {
      expect(text).toContain(String(status));
    }
    if (code) {
      expect(text?.replaceAll("\\", "")).toContain(code);
    }
    expect(text).not.toContain("private-canary");
    expect(text?.replaceAll("\\", "")).toContain("Request ID: req_channel");
  });

  it("redacts account data in format summaries without hiding the request rejection", () => {
    const message =
      "Request rejected for org-fixture and person@example.test: unsupported parameter temperature. See https://fixture.invalid/docs/errors";
    const text = knownReply(
      new FailoverError(message, {
        provider,
        model: "fixture",
        reason: "format",
        status: 400,
        rawError: message,
      }),
      groupCtx,
    )?.text?.replaceAll("\\", "");
    expect(text).toContain("unsupported parameter temperature");
    expect(text).toContain("https://fixture.invalid/docs/errors");
    expect(text).not.toMatch(/org-fixture|person@example\.test/u);
  });
});

it("keeps HTTP server failures ahead of connection wording in provider details", () => {
  const error = new FailoverError("503 connection error: private-canary", {
    reason: "timeout",
    status: 503,
  });
  expect(knownReply(error)?.text).toBe(
    "⚠️ The model provider returned a temporary internal error before replying. Try again in a moment, or switch to another model if it keeps happening.",
  );
});

it("puts sanitized HTTP 400 prompt-size guidance in the terminal reply payload", () => {
  const raw = `400 ${JSON.stringify({
    error: {
      type: "invalid_request_error",
      message:
        "This prompt is longer than the free tier allows for a single request. Shorten it, or add credits to use this model without the free-tier cap.",
    },
    request_id: "req_prompt_size_canary",
  })}`;
  const error = new FailoverError(raw, {
    reason: "rate_limit",
    provider: "openai",
    model: "test-model",
    status: 400,
    rawError: raw,
  });

  const payload = knownReply(error);

  expect(payload).toMatchObject({ isError: true });
  expect(payload?.text).toContain(promptSizeGuidance);
  expect(payload?.text).toContain("HTTP 400");
});

it("preserves local capacity guidance through provider-looking wrappers without leaking detail", () => {
  const local = new WorkerTaskError("private-capacity-detail", "overloaded");
  const wrapped = new FailoverError("503 overloaded private-wrapper-detail", {
    reason: "overloaded",
    status: 503,
    cause: local,
  });
  for (const error of [local, wrapped, new AggregateError([local], "503 overloaded")]) {
    expect(knownReply(error)).toMatchObject({
      text: "OpenClaw's local workers are at capacity. Check the conversation for completed work before trying again.",
      isError: true,
    });
  }
  const provider = Object.assign(new Error("provider overloaded", { cause: local }), {
    status: 503,
  });
  expect(knownReply(provider)?.text).not.toContain("local workers");
  expect(knownReply(provider)).toBeDefined();
});

const missingFallback: FallbackAttempt = {
  provider: "clawrouter",
  model: "anthropic/claude-opus-5-5",
  reason: "model_not_found",
  error: "ClawRouter catalog does not offer anthropic/claude-opus-5-5 to this key",
};
const fallbackSummary = (requested: FallbackAttempt, order: "requested-first" | "reordered") => {
  const route = (attempt: FallbackAttempt, routeOrigin: ModelFallbackRouteOrigin) => ({
    provider: attempt.provider,
    model: attempt.model,
    routeOrigin,
    routeResolution: "resolved" as const,
  });
  const chain = [
    { attempt: requested, candidate: route(requested, "requested") },
    { attempt: missingFallback, candidate: route(missingFallback, "configured-fallback") },
  ];
  if (order === "reordered") {
    chain.reverse();
  }
  const last = order === "reordered" ? requested : missingFallback;
  try {
    throwFallbackFailureSummary({
      attempts: chain.map((leg) => leg.attempt),
      candidates: chain.map((leg) => leg.candidate),
      lastError: new FailoverError(last.error, {
        ...last,
        reason: last.reason ?? "unknown",
        userMessage: last === missingFallback ? "⚠️ fallback-authored copy" : undefined,
      }),
      label: "models",
      formatAttempt: ({ provider, model, error, reason }) =>
        `${provider}/${model}: ${error} (${reason})`,
    });
  } catch (error) {
    return error;
  }
  throw new Error("expected a fallback summary");
};
const modelNotFound = expect.stringContaining("This model was not found");

it.each([
  ["rate limit", { reason: "rate_limit", error: "429 Rate limit reached for gpt-5.4-mini" }],
  [
    "Daybreak refusal",
    {
      reason: "format",
      code: "OPENAI_ACCESS_PROGRAM_UNAVAILABLE",
      error:
        "This Daybreak program is not advertised for the current account, model, and runtime. Turn Daybreak off for this chat or refresh account capabilities.",
    },
  ],
  [
    "transcript race",
    { reason: "unknown", error: "SQLite transcript changed while preparing rewrite for s-1" },
  ],
] as const)("a fallback chain after a %s shows the requested route's card", (_name, leg) => {
  const requested = { provider: "openai", model: "gpt-5.4-mini", ...leg };
  const alone = knownReply(new FailoverError(requested.error, requested))?.text;
  expect(alone).not.toEqual(modelNotFound);
  for (const order of ["requested-first", "reordered"] as const) {
    expect(knownReply(fallbackSummary(requested, order))?.text).toBe(alone);
  }
});

it("keeps the model-not-found card when the requested model is missing too", () => {
  const err = fallbackSummary(
    {
      provider: "openai",
      model: "gpt-retired",
      reason: "model_not_found",
      error: "The model `gpt-retired` does not exist",
      status: 404,
    },
    "requested-first",
  );
  expect(knownReply(err)?.text).toEqual(modelNotFound);
});

it("describes a requested route that was only skipped by its rate-limit reason", () => {
  const skipped: FallbackAttempt = {
    provider: "openai",
    model: "gpt-5.4-mini",
    reason: "rate_limit",
    code: MODEL_FALLBACK_SKIPPED_CODE,
    error: "Shared model token rate limit; trying clawrouter/anthropic/claude-opus-5-5 first",
  };
  const text = knownReply(fallbackSummary(skipped, "requested-first"))?.text;
  expect(text).not.toEqual(modelNotFound);
  expect(text).not.toContain("Shared model token");
  expect(text).not.toContain("fallback-authored");
});

it("names billing when the next turn finds the profile still in billing cooldown", async () => {
  const profileId = "openai:private-profile";
  const store = authStore({ [profileId]: apiKey("unused-key") });
  setProfileCooldown(store, profileId, { cooldownReason: "billing" });
  const plan = profilePlan(profileId);
  const err = await resolvePreparedRuntimeAuthAttempts({
    attempts: [
      { kind: "profile", plan, profileId },
      {
        kind: "direct",
        plan: authProvider,
        allowAuthProfileFallback: false,
        requiresPriorProfileAttempt: true,
      },
    ],
    store,
    model: platformModel,
    modelId: platformModel.id,
    errorMessage: "prepared auth failed",
    materializeModel: async () => platformModel,
    resolveAuth: async () => ({ plan: authProvider, auth: "unused" }),
  }).catch((error: unknown) => error);

  const text = knownReply(err)?.text;
  expect(text).toBe(
    "⚠️ The AI service reported a billing problem. Check your account's credit balance and usage limits before trying again.",
  );
  expect(text).not.toContain(profileId);
});

it.each(["billing route requested", "provider-authored route requested"] as const)(
  "keeps billing guidance when a chain ends on provider-authored copy (%s)",
  (shape) => {
    const billing: FallbackAttempt = {
      provider: "openai",
      model: "gpt-5.4-mini",
      reason: "billing",
      error: "402 You exceeded your current quota, please check your plan and billing details.",
      status: 402,
    };
    const planLimit: FallbackAttempt = {
      provider: "google",
      model: "gemini-4-argon",
      reason: "rate_limit",
      error: "429 Monthly plan allowance exhausted",
      status: 429,
      rateLimitResetAt: Date.now() + 1_051_200_000,
    };
    const origin = (attempt: FallbackAttempt) =>
      (shape === "billing route requested") === (attempt === billing)
        ? ("requested" as const)
        : ("configured-fallback" as const);
    let err: unknown;
    try {
      throwFallbackFailureSummary({
        attempts: [billing, planLimit],
        candidates: [billing, planLimit].map((attempt) => ({
          provider: attempt.provider,
          model: attempt.model,
          routeOrigin: origin(attempt),
          routeResolution: "resolved" as const,
        })),
        lastError: new FailoverError(planLimit.error, {
          ...planLimit,
          reason: "rate_limit",
          userMessage:
            "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw. Until then, use a Gemini API key.",
          providerAuthoredUserMessage: true,
        }),
        label: "models",
        formatAttempt: ({ provider, model, error, reason }) =>
          `${provider}/${model}: ${error} (${reason})`,
      });
    } catch (error) {
      err = error;
    }

    expect(knownReply(err)?.text).toContain("billing");
    const message = err instanceof Error ? err.message : String(err);
    const failoverFacts = resolveReplyFailoverFacts(err, message);
    const failureSummary = resolveReplyFailureSummary({
      error: err,
      message,
      facts: failoverFacts,
      attempts: err instanceof FailoverError ? err.attempts : undefined,
    });
    expect(
      buildExternalRunFailureReply({ message, error: err }, { failoverFacts, failureSummary }).text,
    ).toContain("billing");
  },
);

it.each([
  { diagnostic: "finished summary", status: 401, hasRawError: false, subtype: undefined },
  { diagnostic: "contradictory HTTP status", status: 500, hasRawError: true, subtype: undefined },
  { diagnostic: "provider response", status: 401, hasRawError: true, subtype: "api_key_rejected" },
])("requires provider evidence for an access subtype: $diagnostic", (fixture) => {
  const requested = { provider: "fixture", model: "requested" };
  const rawError = '401 {"error":{"code":"invalid_api_key","message":"Incorrect API key"}}';
  const error = new FailoverError(fixture.hasRawError ? "Provider request failed" : rawError, {
    ...requested,
    reason: "auth",
    status: fixture.status,
    rawError: fixture.hasRawError ? rawError : undefined,
  });
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({ attempts, candidate: requested, error });
  const [attempt] = attempts;
  expect(attempt).toBeDefined();
  if (!attempt) {
    throw new Error("Expected the requested route attempt");
  }
  const fallback = { provider: "other", model: "fallback", reason: "overloaded" } as const;
  const aggregate = new FailoverError("All models failed", {
    ...fallback,
    requested,
    attempts: [
      { ...attempt, reason: "auth" },
      { ...fallback, error: "Service overloaded" },
    ],
  });
  for (const terminal of [error, aggregate]) {
    expect(
      resolveReplyFailoverFacts(terminal, terminal.message).specificProviderAccessFailure,
    ).toBe(fixture.subtype);
  }
});

it("keeps a single provider's own billing copy", () => {
  const copy = "⚠️ Your Google AI plan has no credit left. Add credit in AI Studio.";
  const err = new FailoverError("402 payment required", {
    reason: "billing",
    provider: "google",
    model: "gemini-4-argon",
    status: 402,
    userMessage: copy,
    providerAuthoredUserMessage: true,
  });
  const failoverFacts = resolveReplyFailoverFacts(err, err.message);
  const failureSummary = resolveReplyFailureSummary({
    error: err,
    message: err.message,
    facts: failoverFacts,
  });
  expect(failureSummary?.kind).toBe("billing");
  expect(
    buildExternalRunFailureReply(
      { message: err.message, error: err },
      { failoverFacts, failureSummary },
    ).text,
  ).toBe(copy);
});

it.each([1_000, 1_051_200_000])(
  "keeps provider allowance copy ahead of a generic reset summary (%i ms)",
  (retryAfterMs) => {
    const copy =
      "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw. Until then, use a Gemini API key.";
    const err = new FailoverError("429 Request cannot be served", {
      reason: "rate_limit",
      provider: "google",
      model: "gemini-4-carbon",
      status: 429,
      rateLimitResetAt: Date.now() + retryAfterMs,
      userMessage: copy,
      providerAuthoredUserMessage: true,
    });
    const failoverFacts = resolveReplyFailoverFacts(err, err.message);
    const failureSummary = resolveReplyFailureSummary({
      error: err,
      message: err.message,
      facts: failoverFacts,
    });
    expect(
      buildExternalRunFailureReply(
        { message: err.message, error: err },
        { failoverFacts, failureSummary },
      ),
    ).toEqual({ text: copy, isGenericRunnerFailure: false, summaryAsTitle: true });
  },
);
