import { describe, expect, it, vi } from "vitest";
import { Agent } from "../../packages/agent-core/src/agent.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { createHookRunner } from "../plugins/hooks.js";
import { createMockPluginRegistry, TEST_PLUGIN_AGENT_CTX } from "../plugins/hooks.test-fixtures.js";
import { AuthProfileAuthorizationError } from "./auth-profiles/authorization-contract.js";
import { handleAgentEnd, handleAgentStart } from "./embedded-agent-subscribe.handlers.lifecycle.js";
import { createContext } from "./embedded-agent-subscribe.handlers.lifecycle.test-helpers.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import { createReplyDelivery } from "./embedded-agent-subscribe.reply-delivery.js";

const { emitAgentEventMock } = vi.hoisted(() => ({ emitAgentEventMock: vi.fn() }));
const identity = { sessionId: "session-1", agentId: "main" };
const BEFORE_AGENT_FINALIZE_EVENT = {
  runId: "run-1",
  sessionId: "session-1",
  stopHookActive: false,
};

vi.mock(import("../infra/agent-events.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  emitAgentEvent: emitAgentEventMock,
  getAgentEventLifecycleGeneration: () => "test-generation",
  isAgentEventLifecycleGenerationCurrent: (generation: string) => generation === "test-generation",
  registerAgentEventLifecycleRotationHandler: vi.fn(),
}));

function errorContext(errorMessage: string, assistant: Record<string, unknown> = {}) {
  const onAgentEvent = vi.fn();
  const ctx = createContext(
    { role: "assistant", stopReason: "error", content: [], errorMessage, ...assistant },
    { onAgentEvent },
  );
  ctx.state.livenessState = "working";
  return { ctx, onAgentEvent };
}
function warnMeta(ctx: EmbeddedAgentSubscribeContext): Record<string, unknown> {
  return vi.mocked(ctx.log.warn).mock.calls[0]?.[1] ?? {};
}
function expectEvent(onAgentEvent: ReturnType<typeof vi.fn>, data: Record<string, unknown>) {
  expect(onAgentEvent).toHaveBeenCalledWith({ stream: "lifecycle", data });
}

describe("embedded lifecycle", () => {
  it.each(["start", "end"] as const)("keeps identity on %s events", async (phase) => {
    emitAgentEventMock.mockClear();
    const onAgentEvent = vi.fn();
    const ctx = createContext(undefined, { onAgentEvent });
    const terminal = phase === "end";
    Object.assign(ctx.params, {
      ...identity,
      ...(terminal ? { lifecycleGeneration: "pre-restart-generation" } : {}),
    });
    if (terminal) {
      await handleAgentEnd(ctx);
    } else {
      handleAgentStart(ctx);
    }
    expect(emitAgentEventMock).toHaveBeenCalledWith({
      runId: "run-1",
      sessionKey: "agent:main:main",
      ...identity,
      ...(terminal ? { lifecycleGeneration: "pre-restart-generation" } : {}),
      stream: "lifecycle",
      data: terminal
        ? expect.objectContaining({ phase })
        : { phase, startedAt: expect.any(Number) },
    });
    if (!terminal) {
      expect(onAgentEvent).toHaveBeenCalledExactlyOnceWith({
        stream: "lifecycle",
        data: emitAgentEventMock.mock.calls[0]?.[0].data,
      });
    }
  });

  it("suggests retrying when account authorization is temporarily unavailable", async () => {
    const agent = new Agent({
      streamFn: () => Promise.reject(new AuthProfileAuthorizationError("unavailable")),
    });
    await agent.prompt("Summarize the project notes.");
    const onAgentEvent = vi.fn();
    await handleAgentEnd(createContext(agent.state.messages.at(-1), { onAgentEvent }));
    expectEvent(onAgentEvent, {
      phase: "error",
      error: "OpenClaw couldn't check your sign-in. Wait a moment, then try again.",
      errorObservation: expect.objectContaining({
        providerErrorCode: "MCP_AUTHORIZATION_UNAVAILABLE",
        providerRuntimeFailureKind: "auth_unavailable",
      }),
    });
  });

  it("reports a lost Persistent response chain to the live chat and history", async () => {
    const failure = Object.assign(
      new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      ),
      { code: "persistent_chain_lost" },
    );
    const agent = new Agent({ streamFn: () => Promise.reject(failure) });
    await agent.prompt("Verify the completed action.");
    const onAgentEvent = vi.fn();
    await handleAgentEnd(createContext(agent.state.messages.at(-1), { onAgentEvent }));
    expectEvent(onAgentEvent, {
      phase: "error",
      error: expect.stringContaining("Persistent lost the response chain"),
      errorObservation: expect.objectContaining({ providerErrorCode: "persistent_chain_lost" }),
    });
  });

  it("sends the wrong provider address to the live chat and history", async () => {
    const { ctx, onAgentEvent } = errorContext(
      "200: proofsrv/proof-model: OpenAI-compatible streamed responses must be text/event-stream or JSON; got text/html.",
      {
        provider: "proofsrv",
        model: "proof-model",
        errorCode: "invalid_provider_content_type",
      },
    );
    await handleAgentEnd(ctx);
    expectEvent(onAgentEvent, {
      phase: "error",
      error: expect.stringContaining("Check the provider's base URL."),
      livenessState: "blocked",
      errorObservation: expect.objectContaining({
        providerErrorCode: "invalid_provider_content_type",
      }),
    });
  });

  it("omits raw HTML auth bodies from console diagnostics", async () => {
    const { ctx, onAgentEvent } = errorContext(
      "403 <!DOCTYPE html><html><body>Access denied</body></html>",
      {
        provider: "openai",
        model: "test-model",
      },
    );
    await handleAgentEnd(ctx);
    expect(warnMeta(ctx)).toMatchObject({ providerRuntimeFailureKind: "auth_html" });
    expect(warnMeta(ctx).consoleMessage).not.toContain("rawError=");
    expect(warnMeta(ctx).consoleMessage).not.toContain("<html>");
    expectEvent(onAgentEvent, {
      phase: "error",
      error:
        "Couldn't sign in to the AI service. Sign in again under Models in the OpenClaw app or run `openclaw configure`.",
      errorObservation: expect.objectContaining({ providerRuntimeFailureKind: "auth_html" }),
      livenessState: "blocked",
    });
  });

  it.each([
    {
      raw: "x-api-key: sk-abcdefghijklmnopqrstuvwxyz123456",
      secret: "sk-abcdefghijklmnopqrstuvwxyz123456",
      error: "LLM request failed.\n\nError details: x-api-key: ***",
      observation: { providerRuntimeFailureKind: "unclassified" },
    },
    {
      raw: '{"type":"error","error":{"type":"server_error","message":"Upstream failed synthetic-private-tool-output x-api-key: SECRET_CANARY_69737"}}',
      secret: "SECRET_CANARY_69737",
      error:
        "⚠️ The AI service is having trouble. Please try again in a moment.\n\nError details: Upstream failed synthetic-private-tool-output x-api-key: ***",
      observation: {
        providerErrorType: "server_error",
        providerErrorMessagePreview: "Upstream failed synthetic-private-tool-output x-api-key: ***",
      },
    },
  ])(
    "redacts provider diagnostics before publishing: $secret",
    async ({ raw, secret, error, observation }) => {
      const { ctx, onAgentEvent } = errorContext(raw, { errorCode: "opaque-provider-code" });
      await handleAgentEnd(ctx);
      expect(warnMeta(ctx)).not.toHaveProperty("error");
      expect(warnMeta(ctx)).not.toHaveProperty("rawErrorPreview");
      expect(warnMeta(ctx)).not.toHaveProperty("providerErrorMessagePreview");
      expect(JSON.stringify(vi.mocked(ctx.log.warn).mock.calls)).not.toContain(
        "synthetic-private-tool-output",
      );
      expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain("rawError");
      expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain("opaque-provider-code");
      expectEvent(onAgentEvent, {
        phase: "error",
        error,
        errorObservation: expect.objectContaining(observation),
        livenessState: "blocked",
      });
    },
  );
  it.each(["Request refused", ""])("keeps redacted type; hides opaque code %j", async (message) => {
    const { ctx, onAgentEvent } = errorContext(message, {
      errorCode: "user_budget_exceeded",
      errorType: "x-api-key: private-fixture-value",
    });
    await handleAgentEnd(ctx);
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: expect.objectContaining({
        errorObservation: expect.objectContaining({
          providerErrorCode: undefined,
          providerErrorType: "x-api-key: ***",
        }),
      }),
    });
  });

  it("keeps type-only allowance diagnostics consistent before redaction", async () => {
    const { ctx, onAgentEvent } = errorContext("402: daily usage limit reached, resets tomorrow", {
      provider: "proxy",
      errorType: "user_budget_exceeded x-api-key: private-fixture-value",
    });
    ctx.params.providerOwner = {
      id: "proxy",
      matchesRequestScopedPaymentError: ({ errorType }) =>
        errorType === "user_budget_exceeded x-api-key: private-fixture-value",
    };
    await handleAgentEnd(ctx);
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: expect.objectContaining({
        error: expect.stringContaining("This request exceeds your usage allowance"),
        errorObservation: expect.objectContaining({
          failoverReason: "format",
          providerRuntimeFailureKind: "unclassified",
          providerErrorType: "user_budget_exceeded x-api-key: ***",
        }),
      }),
    });
    expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain("private-fixture-value");
  });

  it("classifies a rejected key from provider facts before redaction", async () => {
    const { ctx, onAgentEvent } = errorContext(
      '401 {"error":{"message":"Incorrect API key provided: sk-synthetic-opaque-key","code":"invalid_api_key"}}',
      {
        provider: "fixture",
        model: "test-model",
      },
    );
    await handleAgentEnd(ctx);
    expect(onAgentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorObservation: expect.objectContaining({
            providerErrorCode: "api_key_rejected",
            httpStatus: 401,
          }),
        }),
      }),
    );
  });

  it("reports a credential gateway's missing key to the live chat after its body was clipped", async () => {
    const { ctx, onAgentEvent } = errorContext("401 status code (no body)", {
      provider: "fixture",
      model: "test-model",
      errorCode: "gateway_credential_missing",
    });
    await handleAgentEnd(ctx);
    expectEvent(
      onAgentEvent,
      expect.objectContaining({
        error:
          "The credential gateway couldn't find credentials for this model provider. Add or reconnect the provider in your gateway or credential vault, then try again.",
        errorObservation: expect.objectContaining({
          failoverReason: "auth",
          providerErrorCode: "gateway_credential_missing",
        }),
      }),
    );
  });

  it("sanitizes model and provider console control characters", async () => {
    const { ctx } = errorContext("connection refused", {
      provider: "anthropic\u009b\u001b]8;;https://evil.test\u0007",
      model: "claude\tsonnet\n4",
    });
    await handleAgentEnd(ctx);
    expect(warnMeta(ctx).consoleMessage).toContain(
      "embedded run agent end: runId=run-1 isError=true model=claude sonnet 4 provider=anthropic]8;;https://evil.test failoverReason=",
    );
    expect(JSON.stringify(vi.mocked(ctx.log.warn).mock.calls)).not.toContain("connection refused");
    for (const control of ["\n", "\r", "\t", "\u001b", "\u009b"]) {
      expect(warnMeta(ctx).consoleMessage).not.toContain(control);
    }
  });

  it("overrides embedded abort terminals with the restart stop reason", async () => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(undefined, {
      onAgentEvent,
      resolveTerminalStopReason: () => "restart",
    });
    Object.assign(ctx.state, { terminalStopReason: "aborted", terminalAborted: true });
    await handleAgentEnd(ctx);
    expectEvent(onAgentEvent, { phase: "end", stopReason: "restart", aborted: true });
  });
  it.each([
    {
      toolName: "edit",
      error:
        'Validation failed for tool "edit":\n - edits: required\nReceived arguments:\n{"path":"secret.txt"}',
      validationErrorSummary: "edit tool validation failed: invalid arguments",
    },
    { toolName: "browser", error: "tab not found: secret-token" },
  ])("exposes only a validation summary for aborted $toolName failures", async (lastToolError) => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(undefined, { onAgentEvent });
    Object.assign(ctx.state, { terminalAborted: true, lastToolError });
    await handleAgentEnd(ctx);
    expectEvent(onAgentEvent, {
      phase: "end",
      aborted: true,
      ...(lastToolError.validationErrorSummary
        ? { toolErrorSummary: lastToolError.validationErrorSummary }
        : {}),
    });
    expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain(
      lastToolError.toolName === "edit" ? "Received arguments" : "secret-token",
    );
  });
  it.each([
    {
      name: "surfaces replay-invalid paused lifecycle end state when present",
      state: {
        replayState: { replayInvalid: true, hadPotentialSideEffects: false },
        livenessState: "paused",
      },
      expected: { livenessState: "paused", replayInvalid: true },
    },
    {
      name: "marks tool-use terminal with pre-tool text as abandoned (#76477)",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Initial analysis..." },
        { type: "tool_use", id: "tool_1", name: "read", input: { path: "src/index.ts" } },
      ],
      state: { assistantTexts: ["Initial analysis..."] },
      expected: { livenessState: "abandoned", replayInvalid: true },
    },
    {
      name: "keeps token-limited text replayable when it was never streamed",
      stopReason: "length",
      content: [{ type: "text", text: "Partial answer" }],
      state: { assistantTexts: [] },
      expected: { livenessState: "working" },
    },
    {
      name: "marks a token-limited turn with nothing to deliver as abandoned",
      stopReason: "length",
      state: { assistantTexts: [] },
      expected: { livenessState: "abandoned", replayInvalid: true },
    },
    {
      name: "preserves token-limited deferred media before terminal delivery",
      stopReason: "length",
      state: { deferredBlockReplies: [{ mediaUrls: ["/tmp/render.png"] }] },
      expected: { livenessState: "working" },
    },
    {
      name: "preserves token-limited message-tool-only delivery before runner finalization",
      stopReason: "length",
      state: { messageToolOnlySourceReplyDelivered: true },
      expected: { livenessState: "working" },
    },
    {
      name: "keeps accumulated deterministic side effects from being marked abandoned",
      state: {
        replayState: { replayInvalid: true, hadPotentialSideEffects: false },
        assistantTexts: [],
        hadDeterministicSideEffect: true,
      },
      expected: { livenessState: "working", replayInvalid: true },
    },
    {
      name: "keeps accepted session spawns from being marked abandoned",
      state: {
        replayState: { replayInvalid: true, hadPotentialSideEffects: false },
        assistantTexts: [],
        acceptedSessionSpawns: [
          { runId: "run-child", childSessionKey: "agent:claude:subagent:child" },
        ],
      },
      expected: { livenessState: "working", replayInvalid: true },
    },
  ])("$name", async ({ stopReason, content = [], state, expected }) => {
    const onAgentEvent = vi.fn();
    const ctx = createContext(stopReason ? { role: "assistant", stopReason, content } : undefined, {
      onAgentEvent,
    });
    Object.assign(ctx.state, { livenessState: "working" }, state);
    await handleAgentEnd(ctx);
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "lifecycle",
      data: { phase: "end", ...(stopReason ? { stopReason } : {}), ...expected },
    });
  });

  it.each([
    ["ordinary voice", false, "/tmp/reply.opus", true, true],
    ["silent image", true, "/tmp/private.png", false, false],
    ["silent voice", true, "/tmp/reply.opus", true, true],
  ] as const)(
    "settles orphaned %s before the terminal event",
    async (_name, silentExpected, mediaUrl, audioAsVoice, delivered) => {
      const onAgentEvent = vi.fn();
      const onBlockReply = vi.fn();
      const ctx = createContext(undefined, { onAgentEvent, onBlockReply });
      ctx.params.silentExpected = silentExpected;
      Object.assign(ctx.state, {
        pendingToolMediaUrls: [mediaUrl],
        pendingToolAudioAsVoice: audioAsVoice,
        visibleBlockReplyCount: 0,
        hasToolMediaBlockReply: false,
      });
      vi.mocked(ctx.emitBlockReply).mockImplementation(
        createReplyDelivery({ params: ctx.params, state: ctx.state, log: ctx.log }).emitBlockReply,
      );
      await handleAgentEnd(ctx);
      expect(onBlockReply).toHaveBeenCalledTimes(delivered ? 1 : 0);
      if (delivered) {
        expect(onBlockReply).toHaveBeenCalledWith(
          expect.objectContaining({ mediaUrls: [mediaUrl], audioAsVoice: true }),
        );
        expect(onAgentEvent.mock.invocationCallOrder[0]).toBeGreaterThan(
          onBlockReply.mock.invocationCallOrder[0] ?? Infinity,
        );
      }
      expect(ctx.state).toMatchObject({
        pendingToolMediaUrls: [],
        pendingToolAudioAsVoice: false,
        visibleBlockReplyCount: delivered ? 1 : 0,
        hasToolMediaBlockReply: delivered,
      });
    },
  );
  it("preserves orphaned media without a delivery callback", async () => {
    const ctx = createContext(undefined, { onBlockReply: undefined });
    Object.assign(ctx.state, {
      pendingToolMediaUrls: ["/tmp/reply.opus"],
      pendingToolAudioAsVoice: true,
    });
    await handleAgentEnd(ctx);
    expect(ctx.emitBlockReply).not.toHaveBeenCalled();
    expect(ctx.state.pendingToolMediaUrls).toEqual(["/tmp/reply.opus"]);
    expect(ctx.state.pendingToolAudioAsVoice).toBe(true);
  });

  it.each(["block", "channel"] as const)(
    "resolves compaction before %s flush and delays terminal emission until delivery",
    async (kind) => {
      const { promise, resolve } = createDeferred();
      const { ctx, onAgentEvent } = errorContext("connection refused");
      if (kind === "block") {
        vi.mocked(ctx.flushBlockReplyBuffer).mockReturnValueOnce(promise);
      } else {
        ctx.params.onBlockReplyFlush = () => promise;
      }
      const end = handleAgentEnd(ctx);
      expect(ctx.maybeResolveCompactionWait).toHaveBeenCalledTimes(1);
      expect(ctx.resolveCompactionRetry).not.toHaveBeenCalled();
      expect(onAgentEvent).not.toHaveBeenCalled();
      resolve();
      await end;
      expectEvent(onAgentEvent, {
        phase: "error",
        error:
          "Couldn't connect to the AI service. Check your connection, then try again. For details, open Settings → Logs in the OpenClaw app or run `openclaw logs --follow`.",
        errorObservation: expect.objectContaining({ providerRuntimeFailureKind: "connection" }),
        livenessState: "blocked",
      });
    },
  );
  it("resolves compaction retry after a timed-out terminal hook finalizes the original answer", async () => {
    vi.useFakeTimers();
    try {
      const logger = { error: vi.fn(), warn: vi.fn(), debug: vi.fn() };
      const runner = createHookRunner(
        createMockPluginRegistry([
          {
            hookName: "before_agent_finalize",
            handler: vi.fn(() => new Promise(() => {})),
          },
        ]),
        { logger },
      );
      const onBeforeTerminalDelivery = vi.fn(async () => {
        await runner.runBeforeAgentFinalize(BEFORE_AGENT_FINALIZE_EVENT, TEST_PLUGIN_AGENT_CTX);
      });
      const ctx = createContext(
        {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
        },
        { onBeforeTerminalDelivery },
      );
      ctx.state.assistantTexts = ["done"];
      ctx.state.pendingCompactionRetry = 1;

      const endPromise = handleAgentEnd(ctx);
      await Promise.resolve();

      expect(onBeforeTerminalDelivery).toHaveBeenCalledTimes(1);
      expect(ctx.resolveCompactionRetry).not.toHaveBeenCalled();
      expect(ctx.flushBlockReplyBuffer).not.toHaveBeenCalledWith({ final: true });

      await vi.advanceTimersByTimeAsync(15_000);
      await endPromise;

      expect(logger.error).toHaveBeenCalledWith(
        "[hooks] before_agent_finalize handler from test-plugin failed: timed out after 15000ms",
      );
      expect(ctx.clearAssistantStream).not.toHaveBeenCalled();
      expect(ctx.clearDeferredBlockReplies).not.toHaveBeenCalled();
      expect(ctx.releaseDeferredReplies).toHaveBeenCalledTimes(1);
      expect(ctx.flushBlockReplyBuffer).toHaveBeenCalledWith({ final: true });
      expect(ctx.resolveCompactionRetry).toHaveBeenCalledTimes(1);
      expect(ctx.maybeResolveCompactionWait).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["throw", "reject"] as const)(
    "settles a %s before-lifecycle callback before terminal emission",
    async (kind) => {
      const order: string[] = [];
      const onAgentEvent = vi.fn(() => {
        order.push("event");
      });
      const fail = () => {
        order.push("before");
        throw new Error("hook failed");
      };
      const onBeforeLifecycleTerminal = vi.fn(() => {
        return kind === "throw" ? fail() : Promise.resolve().then(fail);
      });
      await handleAgentEnd(createContext(undefined, { onAgentEvent, onBeforeLifecycleTerminal }));
      expect(order).toEqual(["before", "event"]);
      expect(onBeforeLifecycleTerminal).toHaveBeenCalledTimes(1);
      expectEvent(onAgentEvent, { phase: "end" });
    },
  );
  it.each(["block reject", "block throw"] as const)(
    "still emits a terminal event after %s",
    async (kind) => {
      const onAgentEvent = vi.fn();
      const ctx = createContext(undefined, { onAgentEvent });
      const fail = () => {
        throw new Error("flush failed");
      };
      ctx.flushBlockReplyBuffer = kind === "block throw" ? fail : async () => fail();
      if (kind === "block throw") {
        expect(() => handleAgentEnd(ctx)).toThrow("flush failed");
      } else {
        await expect(handleAgentEnd(ctx)).rejects.toThrow("flush failed");
      }
      expectEvent(onAgentEvent, { phase: "end" });
    },
  );
});
