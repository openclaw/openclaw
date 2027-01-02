import { ACPX_STALE_HANDLE, AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { expect, it, vi } from "vitest";
import { AgentRunTerminalNoticeError } from "../../agents/agent-run-terminal-notice-error.js";
import { resolveInlineProviderApiKeyUsageId } from "../../agents/auth-profiles/usage-state.js";
import { createCliExitFailoverError } from "../../agents/cli-runner/exit-error.js";
import { coerceToFailoverError, FailoverError } from "../../agents/failover-error.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../../agents/failover/error.js";
import { ContextPreparationTimeoutError } from "../../agents/failover/local-preparation-error.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import { GENERIC_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { assertInlineProviderApiKeyUsable } from "../../agents/model-auth-provider-config.js";
import {
  appendFailedCandidateAttempt,
  throwFallbackFailureSummary,
} from "../../agents/model-fallback-attempt.js";
import { TranscriptContinuationUnsupportedError } from "../../agents/model-fallback-transcript-continuation.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelFallbackRouteOrigin,
} from "../../agents/model-fallback.types.js";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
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
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../shared/run-failure-notice.js";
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

it.each(["rate_limit", "billing"] as const)(
  "explains %s when the backup cannot resume",
  (reason) => {
    const error = new TranscriptContinuationUnsupportedError("CLI");
    error.cause = new FailoverError("private diagnostic", { reason });
    for (const reply of [externalReply(error), knownReply(error, { ChatType: "group" })]) {
      expect(reply?.text).toContain(reason.replace("_", " "));
      expect(reply?.text).toContain("repeat");
      expect(reply?.text).not.toContain("private diagnostic");
    }
  },
);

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

it("names the inline API key pause instead of the generic failure", () => {
  vi.useFakeTimers({ now: 1_000_000 });
  try {
    const usageId = resolveInlineProviderApiKeyUsageId("litellm");
    const store = {
      version: 1,
      profiles: {},
      usageStats: {
        [usageId]: { disabledUntil: 1_150_000, disabledReason: "billing" as const },
      },
    };
    let error: unknown;
    try {
      assertInlineProviderApiKeyUsable({ store, provider: "litellm" });
    } catch (err) {
      error = err;
    }
    expect(knownReply(error)).toMatchObject({
      text: "⚠️ This API key is paused. Please try again in about 3 minutes.",
      isError: true,
    });
    expect(
      buildExternalRunFailureReply(
        { message: String(error), error },
        { includeDetails: true, shouldSurfaceToControlUi: true },
      ),
    ).toMatchObject({ isGenericRunnerFailure: false, summaryAsTitle: true });
  } finally {
    vi.useRealTimers();
  }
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

it("explains a changed model catalog without exposing the private account detail", () => {
  const error = new PreparedModelRuntimePublicationSupersededError("private account detail");
  expect(externalReply(error)).toEqual({
    text: "⚠️ Model settings changed during this reply. Check what finished before retrying.",
    isGenericRunnerFailure: false,
    summaryAsTitle: true,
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

it.each([
  ["ACPX_TOOL_OWNERSHIP_CHANGED", "ACP session tool ownership changed.", "tool binding changed"],
  [ACPX_STALE_HANDLE, "ACP handle no longer owns this runtime record.", "A newer session replaced"],
  ["ACPX_GENERATION_SUPERSEDED", "ACP runtime operation was superseded by reset.", "was reset"],
  [
    "ACPX_PROCESS_LEASE_CONFLICT",
    "ACPX process lease lease-canary-987654 belongs to another gateway",
    "could not confirm that it owns the local agent process",
  ],
] as const)(
  "renders actionable recovery guidance for local ACP coordination fence %s without raw diagnostics",
  (detailCode, rawMessage, expectedPhrase) => {
    const direct = new AcpRuntimeError("ACP_TURN_FAILED", rawMessage, { detailCode });
    const wrapped = new Error("attempt wrapper", { cause: direct });
    for (const error of [direct, wrapped]) {
      for (const reply of [
        externalReply(error),
        buildExternalRunFailureReply(
          { message: error.message, error },
          { includeDetails: true, shouldSurfaceToControlUi: true },
        ),
      ]) {
        expect(reply.isGenericRunnerFailure).toBe(false);
        expect(reply.text).toMatch(/^⚠️ /u);
        expect(reply.text).toContain(expectedPhrase);
        expect(reply.text).not.toContain("lease-canary-987654");
      }
      const known = knownReply(error);
      expect(known?.text).toContain(expectedPhrase);
      expect(known?.text).not.toContain("lease-canary-987654");
    }
  },
);

it("does not trust forged provider codes as ACP coordination provenance", () => {
  const forged = new FailoverError("private provider diagnostic", {
    code: "ACPX_TOOL_OWNERSHIP_CHANGED",
    provider: "private-provider",
    reason: "server_error",
    status: 500,
  });
  expect(externalReply(forged)).toEqual({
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
it.each([
  ["no_service", "gateway_credential_missing", "credential gateway or vault"],
  [
    "not_in_session",
    "gateway_provider_not_in_session",
    "existing provider to this credential gateway session",
  ],
])(
  "keeps requested gateway recovery for %s through fallback without exposing it to members",
  (label, code, action) => {
    const requested = { provider: "fixture", model: "primary" };
    const other = { provider: "backup", model: "secondary" };
    const err = new FailoverError("All models failed", {
      ...other,
      requested,
      reason: "auth",
      attempts: [
        {
          ...requested,
          reason: "auth",
          status: 401,
          errorIsProviderDiagnostic: true,
          error: `401 ${JSON.stringify({ error: label, message: "synthetic private instructions" })}`,
        },
        { ...other, reason: "auth", error: "401 Unauthorized" },
      ],
    });
    expect(resolveReplyFailoverFacts(err, err.message).requestedAttemptObservation).toMatchObject({
      ...requested,
      failoverReason: "auth",
      providerErrorCode: code,
    });
    const shared = (audience: "owner" | "member") =>
      buildKnownAgentRunFailureReplyPayload({
        err,
        sessionCtx: groupCtx,
        resolvedVerboseLevel: "off",
        audience,
      })?.text;
    expect(knownReply(err)?.text).toContain("credential gateway");
    expect(shared("owner")).toContain(action);
    expect(shared("owner")).not.toMatch(/Models|private instructions/);
    expect(shared("member")).toBe("⚠️ This assistant couldn’t sign in to the AI service.");
  },
);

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

  expect(payload).toMatchObject({
    isError: true,
    text: `${promptSizeGuidance}\n\nError details: This prompt is longer than the free tier allows for a single request. Shorten it, or add credits to use this model without the free-tier cap.`,
  });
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
it("explains a missing history summary after every fallback model failed", () => {
  const text = `⚠️ ${HISTORY_SUMMARY_FAILED_MESSAGE}`;
  const requested = { provider: "demo", model: "one" };
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({
    attempts,
    candidate: requested,
    error: new FailoverError(text, {
      ...requested,
      reason: "unknown",
      rawError: HISTORY_SUMMARY_FAILED_MESSAGE,
    }),
  });
  const error = fallbackSummary(attempts[0]!, "requested-first");
  for (const shouldSurfaceToControlUi of [true, false]) {
    expect(
      buildExternalRunFailureReply(
        { message: "All models failed", error },
        { shouldSurfaceToControlUi },
      ),
    ).toEqual({ text, isGenericRunnerFailure: false, summaryAsTitle: true });
  }
});

const modelNotFound = expect.stringContaining("This model was not found");

const weeklyReset = Date.parse("2026-12-23T20:00:00Z");
const shortResetCopy = "Try again at 8:00 PM UTC";
const noResetCopy = "Choose another model or try again later";
it.each([
  ["short", { rateLimitResetAt: weeklyReset }, {}, shortResetCopy],
  ["no prose", { rateLimitResetAt: weeklyReset, error: "Limited" }, {}, shortResetCopy],
  ["long", { rateLimitResetAt: weeklyReset + 150_000 }, {}, "in 3 minutes"],
  ["unknown", {}, { reason: "rate_limit" }, noResetCopy],
  [
    "expired",
    {
      rateLimitResetAt: weeklyReset - 60_000,
      error: "You've hit your weekly limit · resets 1pm (America[path]",
    },
    {},
    noResetCopy,
  ],
  ["billing", { rateLimitResetAt: weeklyReset }, { reason: "billing" }, "billing"],
  [
    "requested exhaustion",
    { rateLimitResetAt: weeklyReset, rateLimitRetriesExhausted: 0 },
    {},
    "Automatic rate-limit recovery is disabled for this session",
  ],
  [
    "backup exhaustion",
    { rateLimitResetAt: weeklyReset },
    { rateLimitRetriesExhausted: 2 },
    "Rate-limit recovery stopped on the final model after 2 automatic retries",
  ],
  [
    "backup code",
    { rateLimitResetAt: weeklyReset },
    { code: "selected_auth_profile_unavailable" },
    shortResetCopy,
  ],
] as const)(
  "renders only the requested periodic limit's recorded reset after fallbacks: %s",
  (scenario, limit, backupFields, expected) => {
    const now = weeklyReset - 30_000;
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(now);
    const requested = { provider: "anthropic", model: "fixture" };
    const selected = {
      ...requested,
      rateLimitProvider: "claude-cli",
      reason: "rate_limit" as const,
      error: "You've hit your weekly limit · resets 1pm (America/Los_Angeles)",
      ...limit,
    };
    const backup = {
      provider: "backup",
      model: "another",
      reason: "overloaded" as const,
      rateLimitResetAt: now + 7_200_000,
      ...backupFields,
    };
    const error = new FailoverError("All models failed", {
      ...backup,
      requested,
      attempts: [
        ...(scenario === "unknown" || scenario === "long"
          ? [{ ...selected, rateLimitResetAt: now + 3_600_000 }]
          : []),
        selected,
        backup,
      ],
    });
    const payload = buildKnownAgentRunFailureReplyPayload({
      err: error,
      sessionCtx: directContext,
      resolvedVerboseLevel: "off",
      config: { ui: { prefs: { locale: "en-US" } }, agents: { defaults: { userTimezone: "UTC" } } },
    });
    expect(payload?.text).toContain(expected);
    expect(payload?.text).not.toMatch(/America|\[path\]|1pm|in 1 hour|in 2 hours/u);
    if (scenario === "unknown") {
      expect(
        resolveReplyFailoverFacts(error, error.message).requestedAttemptObservation
          ?.rateLimitResetAt,
      ).toBeUndefined();
    }
  },
);

it("anchors a non-Claude CLI retry hint before a slower fallback fails", () => {
  const start = Date.UTC(2026, 11, 23, 20);
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(start);
  const requested = { provider: "fixture-cli", model: "fixture-model" };
  const error = createCliExitFailoverError({
    context: requested,
    candidates: ["429 Rate limit reached. Retry after 120 seconds."],
    retryEmptyFailure: false,
  });
  const attempts: FallbackAttempt[] = [];
  appendFailedCandidateAttempt({ attempts, candidate: requested, error });
  clock.mockReturnValue(start + 30_000);
  const summary = fallbackSummary(attempts[0]!, "requested-first");
  const facts = resolveReplyFailoverFacts(summary, "All models failed");
  expect(facts.requestedAttemptObservation).toMatchObject({
    provider: requested.provider,
    failoverReason: "rate_limit",
    rateLimitResetAt: start + 120_000,
  });
});

it.each(["claude-cli", "anthropic"])(
  "attributes the requested limit to the executing %s route after fallbacks fail",
  (provider) => {
    const requested = { provider: "anthropic", model: "fixture-model" };
    const reset = Date.UTC(2026, 11, 23, 20);
    const attempts: FallbackAttempt[] = [];
    appendFailedCandidateAttempt({
      attempts,
      candidate: requested,
      error: new FailoverError("Rate limited", {
        provider,
        model: requested.model,
        reason: "rate_limit",
        ...(provider === "claude-cli" && { code: "claude_five_hour_limit" }),
        rateLimitResetAt: reset,
      }),
    });
    const attempt = attempts[0]!;
    expect(attempt.provider).toBe(requested.provider);
    const error = fallbackSummary(attempt, "requested-first");
    const facts = resolveReplyFailoverFacts(error, "All models failed");
    expect(facts.provider).toBe(provider);
    expect(facts.requestedAttemptObservation).toMatchObject({
      provider,
      model: requested.model,
      failoverReason: "rate_limit",
      rateLimitResetAt: reset,
      providerErrorCode: provider === "claude-cli" ? "claude_five_hour_limit" : undefined,
    });
  },
);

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

it("renders host-owned reset guidance for a wrapped direct 429 error carrying rateLimitResetAt", () => {
  const resetAt = Date.UTC(2030, 0, 2, 3, 4);
  const cause = Object.assign(new Error("Muse usage limit reached (tierLimit)."), {
    status: 429,
    rateLimitResetAt: resetAt,
  });
  const wrapped = new Error(
    "Muse Code: Muse usage limit reached (tierLimit); resets at 2030-01-02T03:04:00.000Z. fixture quota exhausted\nRecent Muse stderr:\ninternal trace",
    { cause },
  );
  const config = {
    ui: { prefs: { locale: "en-US" } },
    agents: { defaults: { userTimezone: "UTC" } },
  };
  const failoverFacts = resolveReplyFailoverFacts(wrapped, wrapped.message, config);
  expect(failoverFacts.rateLimitResetAt).toBe(resetAt);
  const failureSummary = resolveReplyFailureSummary({
    error: wrapped,
    message: wrapped.message,
    facts: failoverFacts,
    config,
  });
  const reply = buildExternalRunFailureReply(
    { message: wrapped.message, error: wrapped },
    { failoverFacts, failureSummary },
  );
  expect(reply.isGenericRunnerFailure).toBe(false);
  expect(reply.text).toContain("rate-limited");
  expect(reply.text).toContain("Jan 2, 2030");
  expect(reply.text).not.toContain("in a few minutes");
  expect(reply.text).not.toContain("fixture quota exhausted");
  expect(reply.text).not.toContain("Recent Muse stderr");
});
