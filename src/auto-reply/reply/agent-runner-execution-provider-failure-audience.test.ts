import { AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { describe, expect, it, vi } from "vitest";
import { OAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { createCliTimeoutError } from "../../agents/cli-runner/no-output-timeout-policy.js";
import {
  buildPayloads,
  makePayloadAssistant,
} from "../../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import { buildTraceToolSummary } from "../../agents/embedded-agent-runner/run/run-attempt-result.js";
import { resolveEmbeddedRunTerminal } from "../../agents/embedded-agent-runner/run/terminal-resolution.js";
import {
  expectComplete,
  makeTerminalInput,
} from "../../agents/embedded-agent-runner/run/terminal-resolution.test-support.js";
import { coerceToFailoverError, FailoverError } from "../../agents/failover-error.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import { ProviderAuthError } from "../../agents/model-auth.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../../agents/model-fallback.types.js";
import { POSSIBLE_TOOL_SIDE_EFFECTS_NOTE } from "../../shared/assistant-error-format.js";
import { stripProviderErrorDetails } from "../../shared/provider-run-failure-presentation.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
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

const { runWithModelFallback } = await vi.importActual<
  typeof import("../../agents/model-fallback-runner.js")
>("../../agents/model-fallback-runner.js");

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
) {
  const followupRun = await admit(sessionCtx, owners);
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

describe("ACP agent response audience", () => {
  async function returnedNativeFailure(
    error: AcpRuntimeError,
    sessionCtx: TemplateContext,
    details: { direct: boolean; group: boolean; history: boolean },
    siblings: ReplyPayload[] = [],
  ) {
    const followupRun = await admit(sessionCtx);
    followupRun.run.config.messages = { providerErrorDetails: details };
    const toolMetas = [{ toolName: "write", replaySafe: false }];
    const input = makeTerminalInput({
      assistant: undefined,
      runParams: { config: followupRun.run.config },
      activeErrorContext: { provider: "fixture-acp", model: "selected-model" },
      runToolSummary: buildTraceToolSummary({ toolMetas }),
      attemptOverrides: {
        terminal: { kind: "failed", source: "prompt", error },
        toolMetas,
        replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
      },
      resolveReplayInvalid: () => true,
    });
    const resolved = await resolveEmbeddedRunTerminal(input);
    expectComplete(resolved);
    expect(resolved.result.meta.error).toMatchObject({
      message: error.message,
      fallbackSafe: false,
    });
    const terminal = resolved.result.payloads?.find((payload) => payload.isError);
    if (!terminal?.text) {
      throw new Error("Expected the terminal resolver to produce a native failure notice");
    }
    const producedText = terminal.text;
    const diagnostic = { ...resolved.result.meta.error };
    resolved.result.payloads = [...(resolved.result.payloads ?? []), ...siblings];
    state.runEmbeddedAgentMock.mockResolvedValueOnce(resolved.result);
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx }));
    if (result.kind !== "success") {
      throw new Error(`Expected the returned native result to settle, got ${result.kind}`);
    }
    expect(state.runEmbeddedAgentMock).toHaveBeenCalledOnce();
    expect(input.sessionPromptState.activateInternalPrompt).not.toHaveBeenCalled();
    expect(result.runResult.meta.error).toEqual(diagnostic);
    expect(result.runResult.meta.replayInvalid).toBe(true);
    expect(result.runResult.payloads).toHaveLength(1 + siblings.length);
    expect(result.runResult.payloads?.[0]).toBe(terminal);
    siblings.forEach((sibling, index) =>
      expect(result.runResult.payloads?.[index + 1]).toBe(sibling),
    );
    expect(terminal.text).toContain(POSSIBLE_TOOL_SIDE_EFFECTS_NOTE);
    expect(JSON.stringify(terminal)).not.toContain("PRIVATE_HOST_DIAGNOSTIC");
    return { terminal, producedText };
  }

  it.each([
    { label: "member", sessionCtx: member, canRepair: false },
    { label: "owner", sessionCtx: owner, canRepair: true },
  ])(
    "keeps returned expired-key recovery appropriate for the $label after tool work",
    async ({ sessionCtx, canRepair }) => {
      const answer = { text: "Earlier operation finished." };
      const warning = setReplyPayloadMetadata(
        { isError: true, text: "⚠️ Tool returned HTTP 503" },
        { nonTerminalToolErrorWarning: true },
      );
      const { terminal } = await returnedNativeFailure(
        new AcpRuntimeError("ACP_TURN_FAILED", "429 PRIVATE_HOST_DIAGNOSTIC", {
          agentResponse: {
            code: -32603,
            message:
              'Internal error: 401 {"error":{"message":"API key expired","code":"api_key_expired"}}',
          },
        }),
        sessionCtx,
        { direct: true, group: false, history: true },
        [answer, warning],
      );
      expect(terminal.text).toMatch(/expired|sign.in|authenticat/iu);
      if (canRepair) {
        expect(terminal.text).toMatch(/key/iu);
        expect(terminal.text).toMatch(/replace/iu);
      } else {
        expectMemberNotice(terminal.text);
        expect(terminal.text).not.toMatch(/replace|Models|Gateway owner|set up|setup/iu);
      }
      expect(getReplyPayloadMetadata(terminal)?.providerFailure?.cause).toMatchObject({
        provider: "fixture-acp",
        model: "selected-model",
        failoverReason: "auth",
        code: "api_key_expired",
      });
      expect(terminal.text).not.toMatch(/Error details:|PRIVATE_HOST_DIAGNOSTIC/u);
      expect(answer.text).toBe("Earlier operation finished.");
      expect(warning.text).toBe("⚠️ Tool returned HTTP 503");
    },
  );

  it("keeps a resolved host-only failure and its completed-work warning", async () => {
    const { terminal, producedText } = await returnedNativeFailure(
      new AcpRuntimeError("ACP_TURN_FAILED", '429 {"error":{"message":"PRIVATE_HOST_DIAGNOSTIC"}}'),
      dm,
      { direct: true, group: true, history: true },
    );
    expect(terminal.text).toBe(producedText);
    expect(terminal.text).not.toContain("Error details:");
  });

  it("keeps a resolved unavailable-model notice instead of classifying private 429 diagnostics", async () => {
    const error = new AcpRuntimeError(
      "ACP_TURN_FAILED",
      '429 {"error":{"message":"PRIVATE_HOST_DIAGNOSTIC"}}',
      {
        agentResponse: {
          code: -32603,
          message:
            'Internal error: {"error":{"code":404,"message":"This model is no longer available to new users.","status":"NOT_FOUND"}}',
        },
      },
    );
    const warning = setReplyPayloadMetadata(
      { isError: true, text: "⚠️ Tool returned HTTP 503" },
      { nonTerminalToolErrorWarning: true },
    );
    const { terminal, producedText } = await returnedNativeFailure(
      error,
      dm,
      { direct: true, group: true, history: true },
      [warning],
    );
    expect(terminal.text).toBe(producedText);
    expect(terminal.text).toContain("Choose another model");
    expect(getReplyPayloadMetadata(terminal)?.providerFailure?.cause).toMatchObject({
      provider: "fixture-acp",
      model: "selected-model",
      failoverReason: "model_not_found",
    });
    expect(terminal.text).not.toMatch(/429|503|Error details:|no longer available|rate.limit/iu);
    expect(warning.text).toBe("⚠️ Tool returned HTTP 503");
  });

  it.each([
    { direct: false, group: true, history: false },
    { direct: true, group: true, history: true },
    { direct: true, group: false, history: false },
    { direct: false, group: false, history: true },
  ])("renders resolved unclassified native detail for the group only: %j", async (details) => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const error = new AcpRuntimeError(
      "ACP_TURN_FAILED",
      '503 {"error":{"type":"overloaded_error","message":"PRIVATE_HOST_DIAGNOSTIC"}}',
      {
        agentResponse: {
          code: -32603,
          message: `Internal error: Request denied for owner@example.test at /home/private with token=${secret}. SECOND_SENTENCE`,
        },
      },
    );
    const { terminal, producedText } = await returnedNativeFailure(error, member, details);
    expect(stripProviderErrorDetails(terminal.text ?? "")).toBe(
      stripProviderErrorDetails(producedText),
    );
    expect(terminal.failure?.failoverReason).toBeUndefined();
    expect(terminal.text?.includes("Error details:")).toBe(details.group);
    expect(terminal.text?.includes("Request denied")).toBe(details.group);
    expect(terminal.text).not.toMatch(
      /PRIVATE_HOST_DIAGNOSTIC|owner@example|home\/private|SECOND_SENTENCE/u,
    );
    expect(terminal.text).not.toContain(secret);
    expect(JSON.stringify(terminal)).not.toContain(secret);
  });

  it("keeps earlier answer and tool-warning siblings beside a resolved native failure", async () => {
    const answer = { text: "Earlier operation finished." };
    const warning = setReplyPayloadMetadata(
      { isError: true, text: "⚠️ Tool returned HTTP 503" },
      { nonTerminalToolErrorWarning: true },
    );
    const { terminal } = await returnedNativeFailure(
      new AcpRuntimeError("ACP_TURN_FAILED", "429 PRIVATE_HOST_DIAGNOSTIC", {
        agentResponse: { code: -32603, message: "Internal error: Request denied." },
      }),
      member,
      { direct: false, group: true, history: false },
      [answer, warning],
    );
    expect(terminal.text).toContain("Error details: Request denied.");
    expect(answer.text).toBe("Earlier operation finished.");
    expect(warning.text).toBe("⚠️ Tool returned HTTP 503");
  });

  async function normalizeFailures(...errors: Error[]): Promise<FailoverError> {
    const run = vi.fn(async (_provider: string, model: string) => {
      const error = errors[Number(model.slice("attempt-".length))];
      if (!error) {
        throw new Error("Unexpected fallback candidate");
      }
      throw error;
    });
    const observed: unknown[] = [];
    let failure: unknown;
    try {
      await runWithModelFallback({
        cfg: undefined,
        provider: "fixture-acp",
        model: "attempt-0",
        requestedRouteResolution: "resolved",
        fallbacksOverride: errors.slice(1).map((_, index) => `fixture-acp/attempt-${index + 1}`),
        manifestPlugins: [],
        skipAuthProfileRuntime: true,
        run,
        onError: ({ error }) => {
          observed.push(error);
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(run).toHaveBeenCalledTimes(errors.length);
    expect(observed).toHaveLength(errors.length);
    observed.forEach((error, index) => {
      expect(error).toMatchObject({
        name: "FailoverError",
        rawError: errors[index]?.message,
      });
    });
    if (!(failure instanceof FailoverError)) {
      throw new Error("Expected the real fallback runner to normalize the failure", {
        cause: failure,
      });
    }
    const enriched = coerceToFailoverError(failure, { authMode: "token" });
    if (!enriched) {
      throw new Error("Expected normalized failure enrichment");
    }
    expect(enriched).not.toBe(failure);
    expect(enriched.reason).toBe(failure.reason);
    expect(enriched.rawError).toBe(failure.rawError);
    expect(enriched.cause).toBe(failure.cause);
    return enriched;
  }

  it("retains audience-safe sign-in guidance for an agent authentication failure", async () => {
    for (const ctx of [dm, member, owner]) {
      const payload = await replyTo(
        await normalizeFailures(
          new AcpRuntimeError("ACP_TURN_FAILED", "500 PRIVATE_HOST_STDERR", {
            agentResponse: { message: "401 Invalid API key", code: -32000 },
          }),
        ),
        ctx,
      );
      expect(payload.isError).toBe(true);
      expect(payload.text).toMatch(/key|sign.in|authenticat|connection/iu);
      expect(payload.text).not.toContain("PRIVATE_HOST_STDERR");
      if (ctx === member) {
        expectMemberNotice(payload.text);
      } else if (ctx === owner) {
        expect(payload.text).toMatch(/Gateway owner.*Models/u);
      }
    }
  });

  it("keeps normalized host diagnostics private without suppressing ordinary provider detail", async () => {
    const message = "500 host stderr PRIVATE_HOST_STDERR";
    const error = await normalizeFailures(new AcpRuntimeError("ACP_TURN_FAILED", message));
    const payload = await replyTo(error, dm);
    expect(payload.isError).toBe(true);
    expect(payload.text).not.toMatch(/PRIVATE_HOST_STDERR|Error details:/u);
    const provider = await normalizeFailures(new Error(message));
    expect((await replyTo(provider, dm)).text).toContain("PRIVATE_HOST_STDERR");
  });

  it.each(["agent", "host", "provider"] as const)(
    "presents the requested %s origin, not the last fallback's response",
    async (origin) => {
      const diagnostic = "500 REQUESTED_DIAGNOSTIC";
      const requested =
        origin === "provider"
          ? new Error(diagnostic)
          : new AcpRuntimeError("ACP_TURN_FAILED", diagnostic, {
              agentResponse:
                origin === "agent"
                  ? { message: "Internal error: REQUESTED_REASON", code: -32603 }
                  : undefined,
            });
      const fallback = new AcpRuntimeError(
        "ACP_TURN_FAILED",
        "402 insufficient credits FALLBACK_DIAGNOSTIC",
        {
          agentResponse: {
            message: "Internal error: 402 insufficient credits FALLBACK_REASON",
            code: -32603,
          },
        },
      );
      const error = await normalizeFailures(requested, fallback);
      expect(error.attempts?.map((attempt) => attempt.error)).toEqual([
        diagnostic,
        fallback.message,
      ]);
      expect(
        resolveReplyFailoverFacts(error, error.message).requestedAttemptObservation,
      ).toMatchObject({
        failoverReason: origin === "agent" ? undefined : "server_error",
      });
      const { text } = await replyTo(error, dm);
      expect(text?.includes("REQUESTED_REASON")).toBe(origin === "agent");
      expect(text?.includes("REQUESTED_DIAGNOSTIC")).toBe(origin === "provider");
      expect(text).not.toMatch(/FALLBACK_REASON|FALLBACK_DIAGNOSTIC/u);
      if (origin === "provider") {
        expect(text).toMatch(/billing|credits/iu);
      } else {
        expect(text).not.toMatch(/billing|credits/iu);
      }
      expect(text?.includes("Error details:")).toBe(origin !== "host");
    },
  );

  it.each([
    { shared: false, direct: false, group: true, history: true },
    { shared: true, direct: false, group: true, history: false },
  ])("keeps native lifecycle detail independent of delivery: %j", async (testCase) => {
    const { shared, direct, group, history } = testCase;
    const visible = shared ? group : direct;
    const sessionCtx = shared ? member : { ...dm, Provider: "webchat", Surface: "webchat" };
    state.isInternalMessageChannelMock.mockImplementation((channel) => channel === "webchat");
    const followupRun = await admit(sessionCtx);
    followupRun.run.config.messages = {
      providerErrorDetails: { direct, group, history },
    };
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const error = new AcpRuntimeError("ACP_TURN_FAILED", "500 host stderr PRIVATE_DIAGNOSTIC", {
      agentResponse: {
        code: -32603,
        message: `Internal error: Request denied for owner@example.test at /home/private with token=${secret}. SECOND_SENTENCE`,
      },
    });
    state.runEmbeddedAgentMock.mockRejectedValueOnce(await normalizeFailures(error));
    const { emitAgentEvent } = await import("../../infra/agent-events.js");
    vi.mocked(emitAgentEvent).mockClear();
    const execute = await getExecuteAgentTurnForTest();
    const result = await execute(createMinimalRunAgentTurnParams({ followupRun, sessionCtx }));
    if (result.kind !== "final") {
      throw new Error(`Expected a final reply, got ${result.kind}`);
    }
    const text = result.payload.text;
    expect(result.payload.isError).toBe(true);
    expect(text).not.toMatch(
      /PRIVATE_DIAGNOSTIC|PRIVATE_PROMPT|Bad tool schema|owner@example|home\/private/u,
    );
    expect(text).not.toContain(secret);
    expect(text?.includes("Error details:")).toBe(visible);
    expect(text?.includes("Request denied")).toBe(visible);
    expect(text?.includes("SECOND_SENTENCE")).toBe(visible && !shared);
    const terminal = vi
      .mocked(emitAgentEvent)
      .mock.calls.map(([event]) => event)
      .findLast((event) => event.stream === "lifecycle" && event.data.phase === "error");
    expect(terminal?.data.errorNotice).toContain("Error details: Request denied");
    expect(terminal?.data.errorNotice).toContain("SECOND_SENTENCE");
    expect(terminal?.data.errorNotice).not.toMatch(
      /PRIVATE_DIAGNOSTIC|owner@example|home\/private/u,
    );
    expect(terminal?.data.errorNotice).not.toContain(secret);
    expect(error.message).toBe("500 host stderr PRIVATE_DIAGNOSTIC");
  });
});
