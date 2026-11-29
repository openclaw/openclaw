import { describe, expect, it, vi } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import { FailoverError } from "../../agents/failover-error.js";
import { ProviderAuthError } from "../../agents/model-auth.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import type { TemplateContext } from "../templating.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createNonDirectFailureSessionCtx,
  createTestFallbackSummaryError,
  getExecuteAgentTurnForTest,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";
import { buildKnownAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";

const state = await setupAgentRunnerExecutionTestState();

describe("provider failures seen by non-owners in shared chats", () => {
  const UNAVAILABLE_TEXT = "⚠️ This assistant is temporarily unavailable. Please try again later.";
  const DOCTOR_HINT = "openclaw doctor --fix";
  const OWNER_LIST = ["discord:owner-1"];
  const sharedChat = createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[1]);
  const missingOpenAiKey = () =>
    new ProviderAuthError(
      "missing-provider-auth",
      "openai",
      'No API key found for provider "openai". Configure an API key.',
    );

  async function replyTo(
    error: Error,
    senderIsOwner: boolean | undefined,
    sessionCtx: TemplateContext = sharedChat,
    ownerAllowFrom: readonly string[] = OWNER_LIST,
  ) {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
    const { ownerList } = await resolveCommandAuthorizationAsync({
      ctx: { Provider: sessionCtx.Provider, AccountId: sessionCtx.AccountId },
      cfg: { commands: { ownerAllowFrom: [...ownerAllowFrom] } },
      commandAuthorized: false,
    });
    // Render from admission, not the run's current config (which has no owner list).
    const followupRun = createFollowupRun({ senderIsOwner, ownerNumbers: ownerList });
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx }));
    if (result.kind !== "final") {
      throw new Error(`Expected a final reply, got ${result.kind}`);
    }
    return result.payload;
  }

  it.each([
    ["a missing API key", missingOpenAiKey],
    [
      "an expired provider login",
      () => new OAuthRefreshFailureError({ provider: "openai", message: "invalid_grant" }),
    ],
    [
      "an unpaid provider account",
      () =>
        new FailoverError("402 insufficient credits", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
          status: 402,
          // A saved-login cooldown is not a time when billing will work again.
          soonestCooldownExpiry: Date.now() + 2 * 60 * 60 * 1000,
        }),
    ],
    [
      "a provider outage",
      () =>
        new FailoverError("503 service unavailable", {
          reason: "server_error",
          provider: "openai",
          model: "gpt-5.5",
          status: 503,
        }),
    ],
    [
      "a billing failure followed by a fallback timeout",
      () =>
        createTestFallbackSummaryError({
          message: "All models failed (2)",
          attempts: [
            { provider: "openai", model: "gpt-5.5", error: "402", reason: "billing", status: 402 },
            { provider: "anthropic", model: "claude", error: "timed out", reason: "timeout" },
          ],
        }),
    ],
  ])("says the assistant is unavailable for %s", async (_label, makeError) => {
    const errorLog = vi.mocked((await import("../../runtime.js")).defaultRuntime.error);
    errorLog.mockClear();
    const payload = await replyTo(makeError(), false);
    expect(payload).toMatchObject({ isError: true, text: UNAVAILABLE_TEXT });
    expect(payload.presentation).toBeUndefined();
    // The operator still gets the cause in the gateway log.
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("Embedded agent failed before reply"),
    );
  });

  it.each([
    ["the owner in the same chat", true, sharedChat, OWNER_LIST],
    ["a non-owner in a direct chat", false, { ...sharedChat, ChatType: "direct" }, OWNER_LIST],
    ["a sender of unknown ownership", undefined, sharedChat, OWNER_LIST],
    ["any sender when no owner list is configured", false, sharedChat, []],
    ["any sender when the owner list is only a wildcard", false, sharedChat, ["*"]],
    ["any sender when the only owner is on another channel", false, sharedChat, ["telegram:123"]],
  ] as const)(
    "keeps setup guidance for %s",
    async (_label, senderIsOwner, sessionCtx, ownerAllowFrom) => {
      const payload = await replyTo(missingOpenAiKey(), senderIsOwner, sessionCtx, ownerAllowFrom);
      expect(payload.text).toContain(DOCTOR_HINT);
    },
  );

  it("keeps the completed-work warning when a run times out", async () => {
    const timeout = createCliTimeoutError(
      { provider: "claude-cli" },
      {
        mode: "overall",
        timeoutSeconds: 600,
        observedActivity: true,
        activeToolCount: 0,
        backgroundTaskCount: 0,
      },
      "cli_overall_timeout",
    );
    const payload = await replyTo(timeout, false);
    expect(payload.text).toContain("Check its results before trying again");
  });

  it("gives a non-owner the owner's copy when the provider request times out", async () => {
    const timeout = () =>
      new FailoverError("LLM request timed out.", {
        reason: "timeout",
        provider: "openai",
        model: "gpt-5.5",
        status: 408,
      });
    const ownerPayload = await replyTo(timeout(), true);
    const nonOwnerPayload = await replyTo(timeout(), false);
    expect(nonOwnerPayload.text).not.toBe(UNAVAILABLE_TEXT);
    expect(nonOwnerPayload.text).toBe(ownerPayload.text);
  });

  it("keeps the completed-work warning when a fallback times out after a provider outage", async () => {
    const timeout = createCliTimeoutError(
      { provider: "claude-cli" },
      {
        mode: "overall",
        timeoutSeconds: 600,
        observedActivity: true,
        activeToolCount: 0,
        backgroundTaskCount: 0,
      },
      "cli_overall_timeout",
    );
    const chain = createTestFallbackSummaryError({
      message: "All models failed (2)",
      attempts: [
        { provider: "openai", model: "gpt-5.5", error: "503", reason: "server_error", status: 503 },
        { provider: "claude-cli", model: "opus", error: "timed out", reason: "timeout" },
      ],
      cause: timeout,
    });
    const payload = await replyTo(chain, false);
    expect(payload.text).not.toBe(UNAVAILABLE_TEXT);
    expect(payload.text).toContain("Check its results before trying again");
  });

  it("keeps the final failure's copy after an earlier transient provider failure", async () => {
    const chain = createTestFallbackSummaryError({
      message: "All models failed (2)",
      attempts: [
        { provider: "anthropic", model: "claude", error: "529", reason: "overloaded", status: 529 },
        { provider: "openai", model: "gpt-5.5", error: "too long", reason: "context_overflow" },
      ],
    });
    const payload = await replyTo(chain, false);
    expect(payload.text).not.toBe(UNAVAILABLE_TEXT);
  });

  it("keeps failures that are not about the provider", async () => {
    const payload = await replyTo(
      new Error("Preflight compaction required but failed: summary too large"),
      false,
    );
    expect(payload.text).not.toBe(UNAVAILABLE_TEXT);
  });

  it("names the provider's reset time without naming the provider", () => {
    const payload = buildKnownAgentRunFailureReplyPayload({
      err: new FailoverError("429 rate limited", {
        reason: "rate_limit",
        provider: "openai",
        model: "gpt-5.5",
        status: 429,
        rateLimitResetAt: Date.UTC(2099, 0, 1, 15, 0),
      }),
      sessionCtx: sharedChat,
      resolvedVerboseLevel: undefined,
      config: {
        ui: { prefs: { locale: "en-US" } },
        agents: { defaults: { userTimezone: "UTC" } },
      },
      audience: { senderIsOwner: false, ownerNumbers: ["owner-1"] },
    });
    expect(payload?.isError).toBe(true);
    // ICU versions differ in the separator between date and time.
    expect(payload?.text).toMatch(
      /^⚠️ This assistant is temporarily unavailable\. Please try again after Jan 1, 2099\D+3:00\sPM UTC\.$/u,
    );
  });
});
