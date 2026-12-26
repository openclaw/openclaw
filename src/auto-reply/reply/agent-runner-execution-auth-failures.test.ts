import { describe, expect, it } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { CliCredentialRemovedError } from "../../agents/cli-runner/auth-profile-preparation-error.js";
import { FailoverError } from "../../agents/failover-error.js";
import { MissingProviderAuthError, ProviderAuthError } from "../../agents/model-auth.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../../agents/model-fallback.types.js";
import type { TemplateContext } from "../templating.js";
import {
  setupAgentRunnerExecutionTestState,
  getExecuteAgentTurnForTest,
  createRunAgentTurnParams,
  createCliFollowupRun,
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createTestFallbackSummaryError,
} from "./agent-runner-execution.test-support.js";

const state = await setupAgentRunnerExecutionTestState();

const providerLoginPresentation = (command: string) => ({
  blocks: [
    {
      type: "buttons",
      buttons: [
        {
          label: "Sign in",
          action: { type: "command", command },
        },
      ],
    },
  ],
});
const PROVIDER_LOGIN_PRESENTATION = providerLoginPresentation("/login openai");

describe("executeAgentTurn: authentication failures", () => {
  it.each([
    ["direct", "anthropic:pasted", 'Saved account "anthropic:pasted"'],
    ["group", "anthropic:pasted", "The selected account"],
    [
      "direct",
      "personal:00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002",
      "Selected personal account",
    ],
  ])("delivers removed-account recovery in %s channel replies", async (chatType, id, label) => {
    const error = new CliCredentialRemovedError(id);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("private-wrapper", { cause: error }),
    );
    state.isInternalMessageChannelMock.mockReturnValue(false);
    const params = createMinimalRunAgentTurnParams();
    params.sessionCtx = {
      ...params.sessionCtx,
      Provider: "discord",
      Surface: "discord",
      ChatType: chatType,
    };
    const executeAgentTurn = await getExecuteAgentTurnForTest();
    expect(await executeAgentTurn(params)).toMatchObject({
      kind: "final",
      payload: {
        text: `⚠️ ${label} was removed. Select a connected account or sign in again under Models, then retry. OpenClaw did not submit this turn.`,
        isError: true,
      },
    });
    if (id.startsWith("personal:")) {
      expect(error.message).not.toContain(id);
    }
  });

  it("keeps OAuth sign-in recovery through fallback summaries", async () => {
    const refreshError = new OAuthRefreshFailureError({
      provider: "openai",
      profileId: "openai:user@example.com",
      message: "invalid_grant",
    });
    const failoverError = new FailoverError("OpenAI OAuth failed", {
      reason: "auth",
      provider: "openai",
      model: "gpt-5.5",
      profileId: "openai:user@example.com",
      authProfileFailure: { allInCooldown: false },
      status: 401,
      cause: refreshError,
    });
    const summaryError = createTestFallbackSummaryError({
      message: "All models failed",
      attempts: [
        {
          provider: "openai",
          model: "gpt-5.5",
          error: "OpenAI OAuth failed",
          reason: "auth",
        },
      ],
      soonestCooldownExpiry: null,
      cause: failoverError,
    });
    state.runEmbeddedAgentMock.mockRejectedValueOnce(summaryError);

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "⚠️ Your model provider needs a new login. Send /login openai from a private chat or the OpenClaw app.",
      );
      expect(result.payload.presentation).toEqual(PROVIDER_LOGIN_PRESENTATION);
    }
  });

  it.each([
    {
      name: "OAuth refresh timeout",
      message: 'OAuth refresh call "refreshOAuthCredential(xai)" exceeded hard timeout (120000ms)',
      expected: "timed out",
      intermediateAttempts: 0,
      needsLogin: false,
    },
    {
      name: "OAuth refresh timeout after several fallbacks",
      message: 'OAuth refresh call "refreshOAuthCredential(xai)" exceeded hard timeout (120000ms)',
      expected: "3 fallback attempts failed",
      intermediateAttempts: 2,
      needsLogin: false,
    },
    {
      name: "OAuth refresh timeout before a skipped candidate",
      message: 'OAuth refresh call "refreshOAuthCredential(xai)" exceeded hard timeout (120000ms)',
      expected: "timed out",
      intermediateAttempts: 0,
      needsLogin: false,
      trailingSkip: true,
    },
    {
      name: "primary login failure before a skipped candidate",
      message: "invalid_grant",
      expected: "needs a new login",
      intermediateAttempts: 0,
      needsLogin: true,
      trailingSkip: true,
      primaryOnly: true,
    },
    {
      name: "expired fallback login",
      message: "invalid_grant",
      expected: "needs a new login",
      intermediateAttempts: 0,
      needsLogin: true,
    },
    {
      name: "transient fallback refresh failure",
      message: "temporary upstream issue",
      expected: "Model login failed",
      intermediateAttempts: 0,
      needsLogin: false,
    },
    {
      name: "fallback transport failure without a timeout",
      message: "fetch failed",
      expected: "Model login failed",
      intermediateAttempts: 0,
      needsLogin: false,
    },
  ])(
    "retains the primary failure for $name",
    async ({
      message,
      expected,
      intermediateAttempts,
      needsLogin,
      trailingSkip = false,
      primaryOnly = false,
    }) => {
      const refreshError = new OAuthRefreshFailureError({
        provider: "xai",
        profileId: "xai:private-profile-canary",
        message,
      });
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        createTestFallbackSummaryError({
          message: "All models failed (2): private-runtime-diagnostic-canary",
          attempts: [
            ...(primaryOnly
              ? []
              : [
                  {
                    provider: "openai",
                    model: "primary-model",
                    reason: "unknown" as const,
                    error:
                      "MCP runtime cleanup could not confirm closure: private-runtime-diagnostic-canary",
                  },
                ]),
            ...Array.from({ length: intermediateAttempts }, () => ({
              provider: "anthropic",
              model: "intermediate-model",
              reason: "server_error" as const,
              error: "private-intermediate-diagnostic-canary",
            })),
            {
              provider: "xai",
              model: "fallback-model",
              reason: "auth",
              authMode: "oauth",
              status: 401,
              error: refreshError.message,
            },
            ...(trailingSkip
              ? [
                  {
                    provider: "anthropic",
                    model: "cooldown-model",
                    reason: "auth" as const,
                    code: MODEL_FALLBACK_SKIPPED_CODE,
                    error: "cooldown-skip-diagnostic-canary",
                  },
                ]
              : []),
          ],
          cause: refreshError,
        }),
      );

      const executeAgentTurn = await getExecuteAgentTurnForTest();
      const params = createMinimalRunAgentTurnParams();
      const result = await executeAgentTurn({
        ...params,
        sessionCtx: {
          ...params.sessionCtx,
          Provider: "discord",
          Surface: "discord",
          ChatType: "channel",
          MessageSid: "msg",
        },
      });

      expect(result.kind).toBe("final");
      if (result.kind === "final") {
        if (primaryOnly) {
          expect(result.payload.text).not.toMatch(/Primary attempt failed|\bfallback\b/iu);
        } else {
          expect(result.payload.text).toContain("Primary attempt failed");
          expect(result.payload.text).toMatch(/\bfallback\b/iu);
        }
        if (trailingSkip) {
          expect(result.payload.text).not.toContain("2 fallback attempts failed");
          expect(result.payload.text).not.toContain("cooldown-skip-diagnostic-canary");
        }
        expect(result.payload.text).toContain("xai");
        expect(result.payload.text).toContain(expected);
        expect(result.payload.text).not.toMatch(/private-.*canary|401/u);
        if (needsLogin) {
          expect(result.payload.presentation).toEqual(providerLoginPresentation("/login xai"));
        } else {
          expect(result.payload.text).not.toContain("expired");
          expect(result.payload.presentation).toBeUndefined();
        }
        if (expected === "Model login failed") {
          expect(result.payload.text).not.toContain("timed out");
        }
      }
    },
  );

  it("omits OAuth profile ids from group reauth guidance", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new OAuthRefreshFailureError({
        provider: "openai",
        profileId: "openai:user@example.com",
        message: "invalid_grant",
      }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        sessionCtx: {
          Provider: "whatsapp",
          MessageSid: "msg",
          ChatType: "group",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toContain("Send /login openai");
      expect(result.payload.text).not.toContain("user@example.com");
      expect(result.payload.presentation).toEqual(PROVIDER_LOGIN_PRESENTATION);
    }
  });

  it.each([["xai", "/login xai"]])(
    "keeps disabled %s OAuth profiles actionable on later turns",
    async (provider, command) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new FailoverError("All OpenAI auth profiles are unavailable", {
          reason: "auth_permanent",
          provider,
          model: "fixture-model",
          authMode: "oauth",
          authProfileFailure: { allInCooldown: true },
        }),
      );

      const executeAgentTurn = await getExecuteAgentTurnForTest();
      const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

      expect(result.kind).toBe("final");
      if (result.kind === "final") {
        expect(result.payload.text).toContain(command);
        expect(result.payload.presentation).toEqual(providerLoginPresentation(command));
      }
    },
  );

  it.each([
    {
      label: "transient OpenAI refresh failures",
      error: new OAuthRefreshFailureError({
        provider: "openai",
        message: "temporary upstream issue",
      }),
    },
  ])("does not offer provider login for $label", async ({ error }) => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.presentation).toBeUndefined();
    }
  });

  it("surfaces Agent SDK OAuth session expiry in Discord channels", async () => {
    const error = new FailoverError(
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      {
        reason: "auth",
        provider: "claude-cli",
        model: "claude-opus-5",
        status: 401,
        rawError: "Failed to authenticate: OAuth session expired and could not be refreshed",
      },
    );
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "channel",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "⚠️ Your model provider needs a new login. Send /login from a private chat or the OpenClaw app.",
      );
      expect(result.payload.presentation).toEqual(providerLoginPresentation("/login"));
    }
  });

  it("settles an expired Claude login with a sign-in title and Models action in webchat", async () => {
    const diagnostic = "Failed to authenticate: OAuth session expired and could not be refreshed";
    const followupRun = createCliFollowupRun("claude-cli", "claude-sonnet-4-6");
    followupRun.run.messageProvider = "webchat";
    state.isInternalMessageChannelMock.mockImplementation((channel) => channel === "webchat");
    state.runCliAgentMock.mockRejectedValueOnce(
      new FailoverError(diagnostic, { provider: "claude-cli", reason: "auth", status: 401 }),
    );
    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    const title = "Claude needs you to sign in again before it can reply.";
    expect(result).toMatchObject({ kind: "final", payload: { isError: true, text: title } });
    const { emitAgentEvent } = await import("../../infra/agent-events.js");
    expect(emitAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: "lifecycle",
        data: expect.objectContaining({
          phase: "error",
          errorNotice: title,
          summaryAsTitle: true,
          errorObservation: { provider: "anthropic", failoverReason: "auth" },
        }),
      }),
    );
  });

  it("surfaces typed missing API-key auth guidance without parsing the message", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new MissingProviderAuthError("openai", {
        mode: "api-key",
        source: "env: OPENAI_API_KEY",
      }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "⚠️ Couldn't connect to OpenAI. Run `openclaw doctor --fix`, then try again. If it still fails, open Models in the OpenClaw app or run `openclaw configure`.",
      );
    }
  });

  it("formats auth-profile failover copy from typed FailoverError metadata", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Auth profile failover exhausted for provider openai", {
        reason: "auth",
        provider: "openai",
        status: 401,
        authProfileFailure: { allInCooldown: true },
        cause: new Error("invalid_grant"),
      }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toContain("Couldn't sign in to OpenAI.");
      expect(result.payload.text).toContain("Open Models in the OpenClaw app to sign in again");
      expect(result.payload.text).not.toMatch(/openclaw (configure|models)/u);
      expect(result.payload.text).not.toContain("invalid_grant");
      expect(result.payload.text).not.toContain("Auth profile failover exhausted");
    }
  });

  it("reports a rate-limited saved login without offering to sign in again", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("Auth profile failover exhausted", {
        reason: "rate_limit",
        provider: "claude-cli",
        authProfileFailure: { allInCooldown: true },
      }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.isError).toBe(true);
      expect(result.payload.text).toBe(
        "Claude CLI is limiting requests. Wait a moment and try again.",
      );
      expect(result.payload.presentation).toBeUndefined();
    }
  });

  it("renders bounded recovery when the selected auth profile is unavailable", async () => {
    state.isInternalMessageChannelMock.mockReturnValue(true);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError('Codex app-server auth profile "openai:private" was not found', {
        reason: "auth",
        provider: "openai",
        status: 401,
        code: "selected_auth_profile_unavailable",
        authProfileFailure: { allInCooldown: false },
        cause: new Error("arbitrary plugin detail for openai:private"),
      }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createMinimalRunAgentTurnParams());

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "This saved login isn't available. Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
      );
      expect(result.payload.text).not.toContain("openai:private");
      expect(result.payload.text).not.toContain("arbitrary plugin detail");
      expect(result.payload.text).not.toContain("/login");
      expect(result.payload.presentation).toBeUndefined();
    }
  });

  it("falls back to a generic provider message for unsafe missing-key provider ids", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new ProviderAuthError(
        "missing-provider-auth",
        "openai`\nrm -rf /",
        'No API key found for provider "openai`\nrm -rf /".',
      ),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createRunAgentTurnParams(createFollowupRun()));

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "⚠️ This AI service isn't set up yet. Sign in under Models in the OpenClaw app or run `openclaw configure`.",
      );
    }
  });

  it("falls back to a bare /login when the provider in the OAuth error is unsafe", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new OAuthRefreshFailureError({ provider: "openai`\nrm -rf /", message: "invalid_grant" }),
    );

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(createRunAgentTurnParams(createFollowupRun()));

    expect(result.kind).toBe("final");
    if (result.kind === "final") {
      expect(result.payload.text).toBe(
        "⚠️ Your model provider needs a new login. Send /login from a private chat or the OpenClaw app.",
      );
      expect(result.payload.presentation).toEqual(providerLoginPresentation("/login"));
    }
  });
});
