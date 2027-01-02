import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import { buildEmbeddedRunBlockedResult } from "../../agents/embedded-agent-runner/run/blocked-run-result.js";
import {
  buildPayloads,
  makePayloadAssistant,
} from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import { FailoverError } from "../../agents/failover-error.js";
import { ProviderAuthError } from "../../agents/model-auth.js";
import { appendFailedCandidateAttempt } from "../../agents/model-fallback-attempt.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
} from "../../agents/model-fallback.types.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { handleReplyAgentRunError } from "./agent-runner-core.js";
import {
  createFollowupRun,
  createMinimalRunAgentTurnParams,
  createMockReplyOperation,
  createNonDirectFailureSessionCtx,
  createTestFallbackSummaryError,
  type EmbeddedAgentParams,
  getExecuteAgentTurnForTest,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  setupAgentRunnerExecutionTestState,
} from "./agent-runner-execution.test-support.js";
import { resolveProviderFailureAudience } from "./get-reply-run-helpers.js";
import { prepareProviderFailurePayload } from "./provider-failure-payload.js";

const state = await setupAgentRunnerExecutionTestState();
const ownerId = "100000000000000001";
const memberId = "100000000000000002";
const ownerAllowFrom = [`discord:${ownerId}`];
const room = {
  ...createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[1]),
  From: "discord:channel:100000000000000003",
};
const member = { ...room, SenderId: memberId };
const owner = { ...room, SenderId: ownerId };
const dm: TemplateContext = {
  Provider: "discord",
  Surface: "discord",
  ChatType: "direct",
  From: `discord:user:${memberId}`,
  SenderId: memberId,
  MessageSid: "msg",
};
const resetAt = Date.UTC(2099, 0, 1, 15, 0);
const profileId = "openai:private-account@example.test";
const missingKey = () =>
  new ProviderAuthError(
    "missing-provider-auth",
    "openai",
    `No API key found for provider "openai". Saved account: ${profileId}`,
  );
const expiredLogin = () =>
  new OAuthRefreshFailureError({ provider: "openai", profileId, message: "invalid_grant" });

async function admit(sessionCtx: TemplateContext, owners: readonly string[] = ownerAllowFrom) {
  const command = await resolveCommandAuthorizationAsync({
    ctx: sessionCtx,
    cfg: owners.length ? { commands: { ownerAllowFrom: [...owners] } } : {},
    commandAuthorized: false,
  });
  const followup = createFollowupRun({
    senderId: sessionCtx.SenderId,
    senderE164: sessionCtx.SenderE164,
    senderIsOwner: command.senderIsOwner,
    messageProvider: sessionCtx.Provider,
    config: {
      ui: { prefs: { locale: "en-US" } },
      agents: { defaults: { userTimezone: "America/New_York" } },
    },
  });
  followup.providerFailureAudience = resolveProviderFailureAudience(command, sessionCtx.Provider);
  return followup;
}

async function replyTo(
  error: Error,
  sessionCtx: TemplateContext = member,
  owners: readonly string[] = ownerAllowFrom,
  admittedOwner?: boolean,
) {
  const followupRun = await admit(sessionCtx, owners);
  followupRun.run.senderIsOwner = admittedOwner ?? followupRun.run.senderIsOwner;
  state.runEmbeddedAgentMock.mockRejectedValueOnce(error);
  const execute = await getExecuteAgentTurnForTest();
  const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx }));
  if (result.kind !== "final") {
    throw new Error(`Expected a final reply, got ${result.kind}`);
  }
  return result.payload;
}

const privateLabels = /openai|anthropic|gpt-5\.5|claude|private-account|invalid_grant/iu;
const shellGuidance = /\bopenclaw\s+(?:doctor|configure|logs|models\s+auth)\b|--profile-id/iu;
const readerRepair =
  /(?:^|[.!?]\s+)(?:⚠️\s*)?(?:please\s+)?(?:open|visit|go to|configure|repair|sign in|log in|set up|update|check your|add (?:a|an|your)|pay|switch)\b|\/login\b/iu;
const missingSetup =
  /credential|api key|setup|set up|configured|configuration|connect|sign.in|login/iu;
const billing = /billing|credit|payment|balance|paid/iu;

function expectMemberNotice(text: string | undefined) {
  expect(text).toBeTruthy();
  expect(text).not.toMatch(privateLabels);
  expect(text).not.toMatch(shellGuidance);
  expect(text).not.toMatch(readerRepair);
}

describe("provider failures in configured shared rooms", () => {
  const title =
    "You've used your Google AI Ultra plan allowance for Gemini in OpenClaw. It refreshes in 12 days, 4 hours.";
  const instructions =
    "Until then, use a Gemini API key and claim the monthly Gemini API credits included with Ultra. Antigravity's limits are separate: https://ai.dev/connect";
  const fullNotice = [title, instructions].join("\n");

  it.each([member, owner, dm])(
    "keeps the public allowance notice in $ChatType for $SenderId",
    async (sessionCtx) => {
      const raw = "429 Monthly usage limit reached for private-account";
      const payloads = buildPayloads({
        provider: "external",
        model: "requested-model",
        providerOwner: { id: "external", formatUserFacingError: () => fullNotice },
        lastAssistant: makePayloadAssistant({
          provider: "external",
          content: [],
          errorType: "usage_limit_reached",
          errorMessage: raw,
        }),
        rateLimitRetriesExhausted: 1,
      });
      const followupRun = await admit(sessionCtx);
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads,
        meta: {
          durationMs: 0,
          replayInvalid: true,
          error: { kind: "incomplete_turn", message: raw, fallbackSafe: false },
        },
      });
      const execute = await getExecuteAgentTurnForTest();
      const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx }));
      const returned = result.kind === "success" ? result.runResult.payloads : undefined;
      if (returned?.length !== 1 || !returned[0]) {
        throw new Error("Expected one returned failure notice");
      }
      const preview = prepareProviderFailurePayload(returned[0], { preview: true });
      expect(preview.text).toBe(title);
      const authorized = sessionCtx.ChatType === "direct";
      const notice = prepareProviderFailurePayload(preview, {
        channel: sessionCtx.Provider,
        cfg: { gateway: { publicOrigin: "https://gateway.example" } },
        ...(authorized || sessionCtx === owner
          ? { allowedRecovery: ["switch_model"] as const }
          : {}),
        ...(authorized ? { fallbackSetting: {} } : {}),
      });
      const actions = authorized
        ? " Send /model to choose another model, or [set up a fallback model](<https://gateway.example/settings/model-providers#agents.defaults.model.fallbacks>)."
        : sessionCtx === owner
          ? " Send /model to choose another model."
          : "";
      expect(notice).toMatchObject({
        text: `> ${authorized ? fullNotice : title}${actions}`,
        isError: true,
        failure: { provider: "external", model: "requested-model", failoverReason: "rate_limit" },
      });
      expect(prepareProviderFailurePayload(notice)).toBe(notice);
    },
  );

  it.each([member, dm])("limits thrown allowance advice in $ChatType", async (sessionCtx) => {
    const err = new FailoverError("429 Monthly usage limit reached", {
      provider: "google",
      model: "requested-model",
      reason: "rate_limit",
      status: 429,
      userMessage: fullNotice,
      providerAuthoredUserMessage: true,
    });
    expect((await replyTo(err, sessionCtx))?.text).toBe(
      sessionCtx.ChatType === "direct" ? fullNotice : title,
    );
  });

  it.each([
    { label: "a missing API key", error: missingKey, cause: missingSetup },
    {
      label: "an expired provider login",
      error: expiredLogin,
      cause: /login|sign.in|authenticat|credential|expired|reconnect/iu,
    },
    {
      label: "a billing failure",
      error: () =>
        new FailoverError("402 insufficient credits", {
          reason: "billing",
          provider: "openai",
          model: "gpt-5.5",
          profileId,
          status: 402,
          soonestCooldownExpiry: resetAt,
        }),
      cause: billing,
    },
    {
      label: "an outage",
      error: () =>
        new FailoverError("503 service unavailable", {
          reason: "server_error",
          provider: "openai",
          model: "gpt-5.5",
          status: 503,
        }),
      cause:
        /(?:service|provider|server).*(?:unavailable|error|problem|failed|respond|busy|trouble|complete the request)|outage/iu,
    },
    {
      label: "billing followed by a fallback timeout",
      error: () =>
        createTestFallbackSummaryError({
          message: "All models failed (2)",
          attempts: [
            { provider: "openai", model: "gpt-5.5", error: "402", reason: "billing", status: 402 },
            { provider: "anthropic", model: "claude", error: "timed out", reason: "timeout" },
          ],
        }),
      cause: billing,
    },
  ])("names $label without asking the room member to repair it", async ({ error, cause }) => {
    const errorLog = vi.mocked((await import("../../runtime.js")).defaultRuntime.error);
    errorLog.mockClear();
    const payload = await replyTo(error());
    expect(payload.isError).toBe(true);
    expect(payload.text).toMatch(cause);
    expectMemberNotice(payload.text);
    expect(payload.text).not.toContain("2099");
    expect(payload.presentation).toBeUndefined();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("Embedded agent failed before reply"),
    );
  });

  it.each([
    ["member outage", member, "server_error"],
    ["owner outage", owner, "server_error"],
    ["member overload", member, "overloaded"],
    ["owner overload", owner, "overloaded"],
    ["unidentified room sender", room, "server_error"],
    ["private direct chat", dm, "server_error"],
  ] as const)(
    "preserves a replay-unsafe returned failure and its siblings: %s",
    async (_label, ctx, reason) => {
      const overloaded = reason === "overloaded";
      const rawError = overloaded
        ? "503 Service Unavailable"
        : "HTTP 500: private-account upstream failure";
      const [terminal] = buildPayloads({
        provider: "external",
        lastAssistant: makePayloadAssistant({
          provider: "external",
          errorType: overloaded ? "overloaded_error" : "server_error",
          errorMessage: rawError,
          ...(overloaded ? { retryAfterMs: resetAt - Date.now() } : {}),
          content: [],
        }),
      });
      if (!terminal) {
        throw new Error("Expected a native failure payload");
      }
      const originalText = terminal.text;
      const metadata = getReplyPayloadMetadata(terminal);
      expect(metadata).toMatchObject({ terminalProviderError: true, providerFailure: { reason } });
      const warning = setReplyPayloadMetadata(
        { isError: true, text: "⚠️ Tool returned HTTP 503" },
        { nonTerminalToolErrorWarning: true },
      );
      const siblings = overloaded ? [warning] : [{ text: "Earlier answer" }, warning];
      const followupRun = await admit(ctx);
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "read" });
        return {
          payloads: [...siblings, terminal],
          meta: {
            durationMs: 0,
            replayInvalid: true,
            error: { kind: "incomplete_turn", message: rawError, fallbackSafe: false },
          },
        };
      });
      const execute = await getExecuteAgentTurnForTest();
      const result = await execute(
        createMinimalRunAgentTurnParams({ followupRun, sessionCtx: ctx }),
      );
      if (result.kind !== "success") {
        throw new Error("Expected the returned result to settle without replay");
      }
      expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
      const returned = result.runResult.payloads;
      expect(returned).toHaveLength(siblings.length + 1);
      siblings.forEach((sibling, index) => expect(returned?.[index]).toBe(sibling));
      expect(warning.text).toBe("⚠️ Tool returned HTTP 503");
      const notice = returned?.at(-1);
      expect(notice).toBe(terminal);
      expect(getReplyPayloadMetadata(terminal)).toBe(metadata);
      if (ctx === room || ctx === dm) {
        expect(notice?.text).toBe(
          ctx === dm ? originalText : originalText?.split("\n\nError details: ")[0],
        );
        return;
      }
      expect(notice?.text).toMatch(
        overloaded ? /AI service is busy/iu : /AI service couldn’t complete/iu,
      );
      expect(notice?.text).toMatch(/check the conversation for completed work/iu);
      const [copy, detail] = notice?.text?.split("\n\nError details: ") ?? [];
      expect(copy).not.toMatch(privateLabels);
      expect(detail).toBeUndefined();
      if (ctx === owner) {
        expect(notice?.text).toMatch(/Gateway owner.*Models/u);
      } else {
        expectMemberNotice(copy);
        expect(notice?.text).not.toContain("Models");
      }
      if (overloaded) {
        expect(notice?.text).toMatch(/Jan(?:uary)? 1, 2099\D+10:00(?::00)?\sAM (?:EST|GMT-5)/iu);
      }
    },
  );

  it.each([
    ["member", member],
    ["owner", owner],
    ["private direct chat", dm],
  ] as const)("fits a failed summary login to the reader: %s", async (_label, ctx) => {
    const text = "Couldn't sign in to openai. Open Models in the OpenClaw app to sign in again.";
    const followupRun = await admit(ctx);
    state.runEmbeddedAgentMock.mockResolvedValueOnce(
      buildEmbeddedRunBlockedResult({
        text,
        errorKind: "compaction_failure",
        errorMessage: `Auto-compaction failed: 401 ${profileId}`,
        durationMs: 0,
        agentMeta: { sessionId: "session", provider: "openai", model: "gpt-5.5" },
        replayInvalid: false,
        providerFailure: { reason: "auth", rawError: `401 ${profileId}` },
      }),
    );
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx: ctx }));
    const notice =
      result.kind === "success" ? result.runResult.payloads?.[0]?.text : result.payload?.text;
    if (ctx === dm) {
      expect(notice).toBe(text);
      return;
    }
    expect(notice).toMatch(/couldn’t sign in to the AI service/iu);
    expect(notice).not.toMatch(privateLabels);
    if (ctx === owner) {
      expect(notice).toMatch(/Gateway owner.*Models/u);
    } else {
      expectMemberNotice(notice);
    }
  });

  it.each([
    ["gateway_credential_missing", "member", member, /couldn’t sign in/iu],
    ["gateway_credential_missing", "owner", owner, /credential gateway or vault/iu],
    ["api_key_expired", "member", member, /key .* has expired/iu],
    ["api_key_expired", "owner", owner, /replace the expired key/iu],
  ] as const)("explains %s in a failed summary to the %s", async (code, _label, ctx, expected) => {
    const followupRun = await admit(ctx);
    state.runEmbeddedAgentMock.mockResolvedValueOnce(
      buildEmbeddedRunBlockedResult({
        text: "Private text for openai",
        errorKind: "compaction_failure",
        errorMessage: "Auto-compaction failed: Private text for openai",
        durationMs: 0,
        agentMeta: { sessionId: "session", provider: "openai", model: "gpt-5.5" },
        replayInvalid: false,
        providerFailure: { reason: "auth", rawError: "401 status code", code },
      }),
    );
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx: ctx }));
    const notice =
      result.kind === "success" ? result.runResult.payloads?.[0]?.text : result.payload?.text;
    expect(notice).toMatch(expected);
    expect(notice).not.toMatch(privateLabels);
    expect(notice).not.toContain("Models");
    if (ctx === member) {
      expectMemberNotice(notice);
    }
  });

  it.each([
    ["a member", member, ownerAllowFrom, false],
    ["the owner", owner, ownerAllowFrom, false],
    ["a group without configured owners", member, [], false],
    ["a private chat", dm, ownerAllowFrom, true],
  ] as const)("names the provider of an expired key only in private: %s", async (...row) => {
    const [, ctx, owners, named] = row;
    const error = new FailoverError("401 status code", {
      reason: "auth",
      provider: "openai",
      model: "gpt-5.5",
      status: 401,
      code: "api_key_expired",
    });
    const { text } = await replyTo(error, ctx, owners);
    expect(text).toMatch(/key .*has expired/iu);
    expect(/openai/iu.test(text ?? "")).toBe(named);
  });

  it.each([
    ["agent:main:discord:channel:123", false],
    ["agent:main:main", true],
  ] as const)("fits an expired key to an app message in %s", async (sessionKey, named) => {
    const followupRun = await admit(dm);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError("401 status code", {
        reason: "auth",
        provider: "openai",
        model: "gpt-5.5",
        status: 401,
        code: "api_key_expired",
      }),
    );
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute({
      ...createMinimalRunAgentTurnParams({ followupRun, sessionCtx: dm }),
      sessionKey,
    });
    assert(result.kind === "final");
    expect(result.payload.text).toMatch(/key .*has expired/iu);
    expect(/openai/iu.test(result.payload.text ?? "")).toBe(named);
  });

  describe("a credential gateway without the provider's key", () => {
    const exhausted = (authMode?: string) => {
      const requested = { provider: "openai", model: "gpt-5.5" };
      const fallback = { provider: "anthropic", model: "claude" };
      const attempts: FallbackAttempt[] = [];
      for (const candidate of [requested, fallback]) {
        const error = new FailoverError("Provider request failed", {
          ...candidate,
          reason: "auth",
          status: 401,
          authMode,
          rawError: `401 ${JSON.stringify({
            error: "credential_not_found",
            message: "Private setup instructions",
            secret_url: "https://untrusted.example/private-workspace",
          })}`,
        });
        appendFailedCandidateAttempt({ attempts, candidate, error });
      }
      return new FailoverError("All models failed (2)", {
        ...fallback,
        reason: "auth",
        requested,
        attempts: attempts.map((attempt) => Object.assign(attempt, { reason: "auth" as const })),
      });
    };
    const cause = "⚠️ This assistant couldn’t sign in to the AI service.";

    it.each([
      ["member", member, cause],
      [
        "owner",
        owner,
        `${cause} The Gateway owner can add or reconnect the provider in the credential gateway or vault.`,
      ],
    ] as const)("keeps room guidance scoped to the %s audience", async (_label, ctx, expected) => {
      expect((await replyTo(exhausted(), ctx)).text).toBe(expected);
      const { run, providerFailureAudience } = await admit(ctx);
      const outer = await handleReplyAgentRunError(exhausted(), {
        sessionCtx: ctx,
        config: run.config,
        audience: providerFailureAudience,
        replyExpectation: "required",
        resolvedVerboseLevel: "off",
        replyOperation: createMockReplyOperation().replyOperation,
        resolveVisibleReplyDelivery: async () => false,
        returnWithQueuedFollowupDrain: (value) => value,
      });
      expect(outer?.text).toBe(expected);
    });

    it("keeps the cause when a later fallback only timed out", async () => {
      const [missing] = exhausted().attempts ?? [];
      const error = createTestFallbackSummaryError({
        message: "All models failed (2)",
        attempts: [
          { ...missing, provider: "openai", model: "gpt-5.5", reason: "auth" },
          { provider: "anthropic", model: "claude", error: "timed out", reason: "timeout" },
        ],
      });
      expect((await replyTo(error, member)).text).toBe(
        `${cause} Check the conversation for completed work before trying again.`,
      );
    });

    it.each([undefined, "oauth"])(
      "offers no sign-in in a direct chat (auth mode: %s)",
      async (authMode) => {
        const payload = await replyTo(exhausted(authMode), dm);
        expect(payload.text).toBe(
          "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.",
        );
        expect(payload.presentation).toBeUndefined();
        expect(payload).not.toHaveProperty("failure");
      },
    );
  });

  it("addresses shared-room Models guidance to the gateway owner", async () => {
    const payload = await replyTo(missingKey(), owner);
    expect(payload.isError).toBe(true);
    expect(payload.text).toMatch(/gateway(?:['’]s)? owner|owner of (?:the|this) gateway/iu);
    expect(payload.text).toMatch(/\bModels\b/u);
    expect(payload.text).not.toMatch(privateLabels);
    expect(payload.text).not.toMatch(shellGuidance);
  });

  it("recognizes a group member admitted by phone number without a SenderId", async () => {
    const ctx = {
      ...createNonDirectFailureSessionCtx(NON_DIRECT_FAILURE_SURFACE_CASES[4]),
      From: "120000000000@g.us",
      SenderE164: "+12025550102",
    };
    const payload = await replyTo(missingKey(), ctx, ["whatsapp:+12025550101"]);
    expect(payload.text).toMatch(missingSetup);
    expectMemberNotice(payload.text);
  });

  it("does not treat a room address and false owner flag as an identified non-owner", async () => {
    const { run, providerFailureAudience } = await admit(room);
    expect(providerFailureAudience).toBeUndefined();
    expect(run.senderIsOwner).toBe(false);
    expect(run.senderId).toBeUndefined();
    expect((await replyTo(missingKey(), room)).text).toContain("openclaw doctor --fix");
  });

  it.each([
    ["a direct chat", dm, ownerAllowFrom],
    ["no configured owners", member, []],
    ["a wildcard-only owner list", member, ["*"]],
    ["an owner configured only on another channel", member, [`telegram:${ownerId}`]],
  ] as const)("keeps existing setup guidance for %s", async (_label, ctx, owners) => {
    expect((await replyTo(missingKey(), ctx, owners)).text).toContain("openclaw doctor --fix");
  });

  it("does not apply a room notice to an internal delivery", async () => {
    state.isInternalMessageChannelMock.mockImplementation((channel) => channel === "webchat");
    const ctx = { ...room, Provider: "webchat", Surface: "webchat", SenderId: memberId };
    expect((await admit(ctx, [ownerId])).providerFailureAudience).toBeUndefined();
  });

  it("preserves the private Sign in action", async () => {
    const payload = await replyTo(expiredLogin(), dm);
    expect(payload.presentation).toMatchObject({
      blocks: [
        { buttons: [{ label: "Sign in", action: { type: "command", command: "/login openai" } }] },
      ],
    });
  });

  it.each([
    ["member", member],
    ["owner", owner],
    ["unidentified sender", room],
  ] as const)("keeps the outer error path in parity for a room %s", async (_label, ctx) => {
    const { run, providerFailureAudience } = await admit(ctx);
    const payload = await handleReplyAgentRunError(missingKey(), {
      sessionCtx: ctx,
      config: run.config,
      audience: providerFailureAudience,
      replyExpectation: "required",
      resolvedVerboseLevel: "off",
      replyOperation: createMockReplyOperation().replyOperation,
      resolveVisibleReplyDelivery: async () => false,
      returnWithQueuedFollowupDrain: (value) => value,
    });
    expect(payload?.isError).toBe(true);
    expect(payload?.text).toBe((await replyTo(missingKey(), ctx)).text);
  });

  it.each([
    ["overloaded", "This assistant’s AI service is busy."],
    ["server_error", "This assistant’s AI service couldn’t complete the request."],
  ] as const)("retains the provider's deadline after a tool-backed %s", async (reason, cause) => {
    using _ = vi.spyOn(Date, "now").mockReturnValue(resetAt - 120_000);
    const warning = `${cause} Check the conversation for completed work before trying again after `;
    const deadline = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "short",
      timeZone: "America/New_York",
    }).format(resetAt);
    for (const ctx of [member, owner]) {
      const followupRun = await admit(ctx);
      state.runEmbeddedAgentMock.mockImplementationOnce(async (params: EmbeddedAgentParams) => {
        params.onExecutionPhase?.({ phase: "tool_execution_started", tool: "read" });
        throw Object.assign(
          new FailoverError("fixture provider failure", { reason, status: 503 }),
          {
            headers: { "retry-after": "120" },
          },
        );
      });
      const execute = await getExecuteAgentTurnForTest();
      const result = await execute(
        createMinimalRunAgentTurnParams({ followupRun, sessionCtx: ctx }),
      );
      expect(result).toMatchObject({
        kind: "final",
        payload: {
          isError: true,
          text: `⚠️ ${warning}${deadline}.${ctx === owner ? " The Gateway owner can choose another model under Models in the OpenClaw app." : ""}`,
        },
      });
    }
  });

  it("shows a typed rate-limit reset using the configured time zone", async () => {
    const payload = await replyTo(
      new FailoverError("429 rate limited", {
        reason: "rate_limit",
        provider: "openai",
        model: "gpt-5.5",
        status: 429,
        rateLimitResetAt: resetAt,
      }),
    );
    expectMemberNotice(payload.text);
    expect(payload.text).toMatch(/rate.limit|limit|too many requests/iu);
    expect(payload.text).toMatch(/Jan(?:uary)? 1, 2099\D+10:00(?::00)?\sAM (?:EST|GMT-5)/iu);
  });

  it.each([
    ["the owner", { ...dm, SenderId: ownerId }, ownerAllowFrom, undefined, true],
    ["an owner removed while queued", { ...dm, SenderId: ownerId }, ownerAllowFrom, false, false],
    ["a member", dm, ownerAllowFrom, undefined, false],
    ["anyone without a configured owner", dm, [], undefined, false],
  ])(
    "names an unreachable model in a direct chat only for %s",
    async (_label, ctx, owners, admitted, named) => {
      const { text } = await replyTo(
        new FailoverError("connect ECONNREFUSED 127.0.0.1:8000", {
          reason: "timeout",
          provider: "openai",
          model: "gpt-5.5",
          code: "ECONNREFUSED",
          status: 408,
        }),
        ctx,
        owners,
        admitted,
      );
      expect(text).toMatch(
        named
          ? /^⚠️ `openai\/gpt-5\.5` request failed: Couldn't connect to the AI service\./u
          : /^⚠️ Couldn't connect to the AI service\./u,
      );
    },
  );

  it("does not use a fallback's reset as a recovery time for billing", async () => {
    const payload = await replyTo(
      createTestFallbackSummaryError({
        message: "All models failed (2)",
        attempts: [
          { provider: "openai", model: "gpt-5.5", reason: "billing", status: 402 },
          {
            provider: "anthropic",
            model: "claude",
            reason: "rate_limit",
            status: 429,
            rateLimitResetAt: resetAt,
          },
        ],
      }),
    );
    expectMemberNotice(payload.text);
    expect(payload.text).not.toContain("2099");
  });

  it.each(["billing", "rate_limit"] as const)(
    "describes the requested %s route, not the last fallback",
    async (reason) => {
      const limited = {
        provider: "openai",
        model: "limited",
        reason: "rate_limit",
        rateLimitResetAt: resetAt,
      } as const;
      const unpaid = { provider: "anthropic", model: "unpaid", reason: "billing" } as const;
      const [requested, fallback] = reason === "rate_limit" ? [limited, unpaid] : [unpaid, limited];
      const err = new FailoverError("All models failed (2)", {
        ...fallback,
        requested,
        attempts: [requested, fallback],
      });
      const { text } = await replyTo(err);
      expectMemberNotice(text);
      if (reason === "rate_limit") {
        expect(text).toContain("2099");
      } else {
        expect(text).toMatch(billing);
        expect(text).not.toContain("2099");
      }
    },
  );

  it("does not restart an earlier attempt’s relative wait after fallback finishes", async () => {
    const requested = {
      provider: "openai",
      model: "limited",
      reason: "rate_limit",
      error: "Retry in 10 minutes.",
    } as const;
    const fallback = { provider: "anthropic", model: "unpaid", reason: "billing" } as const;
    const err = new FailoverError("All models failed (2)", {
      ...fallback,
      requested,
      attempts: [requested, fallback],
    });
    expect((await replyTo(err)).text).toBe(
      "⚠️ The AI service is rate limiting this assistant. Try again later.",
    );
  });

  it("does not borrow a fallback's retry hint when the requested route was skipped", async () => {
    const requested = { provider: "openai", model: "skipped" };
    const fallback = {
      provider: "anthropic",
      model: "last",
      reason: "rate_limit",
      error: "Retry in 10 minutes.",
    } as const;
    const err = new FailoverError("All models failed. Retry in 10 minutes.", {
      ...fallback,
      requested,
      attempts: [
        { ...requested, reason: "rate_limit", code: MODEL_FALLBACK_SKIPPED_CODE },
        fallback,
      ],
    });
    expect((await replyTo(err)).text).toBe(
      "⚠️ The AI service is rate limiting this assistant. Try again later.",
    );
  });

  it("keeps expired-conversation recovery in the room without telling members to sign in", async () => {
    const expired = () =>
      new FailoverError("No conversation found with session ID", { reason: "session_expired" });
    const shared = await replyTo(expired());
    expect(shared.text).toContain("/new");
    expect(shared.text).not.toMatch(/sign in|Models/u);
    expect((await replyTo(expired(), owner)).text).toMatch(/Gateway owner.*\/new.*Models/u);
    expect((await replyTo(expired(), dm)).text).toContain("sign in under Models");
  });

  const localTimeout = () =>
    createCliTimeoutError(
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

  it("keeps the completed-work warning when a run times out", async () => {
    expect((await replyTo(localTimeout())).text).toContain("Check its results before trying again");
  });

  it("keeps ordinary provider request timeout guidance", async () => {
    const timeout = () =>
      new FailoverError("LLM request timed out.", {
        reason: "timeout",
        provider: "openai",
        model: "gpt-5.5",
        status: 408,
      });
    const control = await replyTo(timeout(), room);
    expect((await replyTo(timeout())).text).toBe(control.text);
  });

  it("keeps the completed-work warning on a timed-out fallback after an outage", async () => {
    const chain = createTestFallbackSummaryError({
      message: "All models failed (2)",
      attempts: [
        { provider: "openai", model: "gpt-5.5", error: "503", reason: "server_error", status: 503 },
        { provider: "claude-cli", model: "opus", error: "timed out", reason: "timeout" },
      ],
      cause: localTimeout(),
    });
    expect((await replyTo(chain)).text).toContain("Check its results before trying again");
  });

  it("keeps the final context failure after an earlier transient provider failure", async () => {
    const chain = createTestFallbackSummaryError({
      message: "All models failed (2)",
      attempts: [
        { provider: "anthropic", model: "claude", error: "529", reason: "overloaded", status: 529 },
        { provider: "openai", model: "gpt-5.5", error: "too long", reason: "context_overflow" },
      ],
    });
    expect((await replyTo(chain)).text).toBe((await replyTo(chain, room)).text);
  });

  it.each(["billing", "auth"] as const)(
    "keeps terminal context-limit guidance after %s",
    async (reason) => {
      const chain = createTestFallbackSummaryError({
        message: "All models failed (2)",
        attempts: [
          { provider: "anthropic", model: "earlier", reason },
          { provider: "openai", model: "last", error: "too long", reason: "context_overflow" },
        ],
      });
      const { text } = await replyTo(chain);
      expect(text).toBe(
        "⚠️ This chat has more information than the model can accept at once. If your message is long, try a shorter version.",
      );
      expect(text).not.toMatch(/billing|sign in|credit/iu);
    },
  );

  it("keeps failures that are not about the provider", async () => {
    const error = new Error("Preflight compaction required but failed: summary too large");
    expect((await replyTo(error)).text).toBe((await replyTo(error, room)).text);
  });
});
