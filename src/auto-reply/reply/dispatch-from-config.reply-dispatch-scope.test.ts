// oxfmt-ignore
import {
  acpMocks,
  createDispatcher,
  createHookCtx,
  emptyConfig,
  hookMocks,
  mockSessionStorePath,
  sessionBindingMocks,
  sessionStoreMocks,
  ttsMocks,
} from "./dispatch-from-config.shared.test-harness.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { clearAgentHarnesses } from "../../agents/harness/registry.js";
import { PARTICIPATION_RUNTIME_ERROR } from "../../agents/participation-ceiling.js";
import { createAgentRunDirectAbortError } from "../../agents/run-termination.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import type { PluginHookReplyDispatchContext } from "../../plugins/hook-types.js";
import {
  createHookRunnerWithRegistry,
  type PluginHookReplyDispatchResult,
} from "../../plugins/hooks.test-fixtures.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import {
  submitSessionControllerTask,
  releaseSessionControllerClaim,
  updateSessionControllerSourcePolicy,
} from "../../sessions/session-controller.mailbox.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import type { ReplyDispatchRun } from "../get-reply-options.types.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { tryDispatchAcpReplyHookCore } from "./dispatch-acp-sdk.js";
import {
  resetDeliverySettlementFixture,
  describe0BeforeEach0,
  dispatchReplyFromConfig,
  createReplyOperation,
  createDispatchGate,
  getSessionControllerOperation,
  globalBeforeAll0,
  setNoAbort,
} from "./dispatch-from-config.test-support.js";
import {
  createDispatchMemorySession,
  dispatchMemorySessionScope,
} from "./dispatch-memory-session.test-support.js";
import type { InternalGetReplyFromConfig } from "./get-reply.types.js";
import { expectCalls } from "./reply-contract.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { requestCurrentSessionStop } from "./reply-run-stop.test-support.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import * as turnAdmission from "./reply-turn-admission.js";
import { buildTestCtx } from "./test-ctx.js";

const handledReply = { handled: true, queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
function dispatch(options: Partial<Parameters<typeof dispatchReplyFromConfig>[0]>) {
  return dispatchReplyFromConfig({
    ctx: createHookCtx(),
    cfg: emptyConfig,
    dispatcher: createDispatcher(),
    ...options,
  });
}

function discordCtx(SessionKey: string, overrides: Parameters<typeof buildTestCtx>[0] = {}) {
  return buildTestCtx({
    Body: "hello",
    BodyForAgent: "hello",
    SessionKey,
    Provider: "discord",
    Surface: "discord",
    To: "C1",
    AccountId: "default",
    ...overrides,
  });
}

beforeAll(async () => {
  await globalBeforeAll0();
  ({ resetInboundDedupe } = await import("./inbound-dedupe.js"));
  ({ runAfterReplyOperationClear } = await import("../../sessions/session-controller.js"));
  const { testing } = await import("../../sessions/session-controller.test-support.js");
  resetSessionControllerForTest = () => testing.resetSessionControllerForTest();
});

describe("dispatchReplyFromConfig reply hook scope", () => {
  beforeEach(() => {
    describe0BeforeEach0();
    setNoAbort();
    const readEntry = (...args: unknown[]) => {
      const { sessionKey } = args[0] as { sessionKey: string };
      return sessionStoreMocks.entriesBySessionKey.get(sessionKey);
    };
    sessionStoreMocks.loadSessionStoreEntry.mockImplementation(readEntry);
    sessionStoreMocks.loadSessionEntry.mockImplementation(readEntry);
  });

  it.each(["accepted", "declined", "substituted"] as const)(
    "keeps media title publication in the host for ACP result: %s",
    async (claim) => {
      const onMediaTitleSource = vi.fn();
      const retained: PluginHookReplyDispatchContext[] = [];
      using bypass = vi
        .spyOn(await import("./dispatch-acp.runtime.js"), "shouldBypassAcpDispatchForCommand")
        .mockResolvedValue(false);
      using attempt = vi
        .spyOn(await import("./dispatch-acp.runtime.js"), "tryDispatchAcpReply")
        .mockImplementation(async (params) => {
          params.onMediaTitleSource?.("Actual voice transcript");
          return handledReply;
        });
      const handler = async (...args: unknown[]) => {
        const [event, ctx] = args as Parameters<typeof tryDispatchAcpReplyHookCore>;
        retained.push(ctx);
        const result = await tryDispatchAcpReplyHookCore(event, ctx);
        if (claim === "declined") {
          return;
        }
        return claim === "accepted" ? result : handledReply;
      };
      const { runner } = createHookRunnerWithRegistry([
        { hookName: "reply_dispatch", pluginId: "media-runtime", priority: 10, handler },
        {
          hookName: "reply_dispatch",
          pluginId: "other-runtime",
          handler: async () => handledReply,
        },
      ]);
      hookMocks.runner.hasHooks.mockImplementation((name) => name === "reply_dispatch");
      hookMocks.runner.runReplyDispatch.mockImplementation(runner.runReplyDispatch);
      await dispatch({
        ctx: { ...createHookCtx(), SessionKey: "agent:test:acp:media" },
        replyOptions: { onMediaTitleSource },
      });
      expect(bypass).toHaveBeenCalledOnce();
      expect(attempt).toHaveBeenCalledOnce();
      const context = expectDefined(retained[0], "retained reply hook context");
      expect(context).not.toHaveProperty("onMediaTitleSource");
      attempt.mock.calls[0]?.[0].onMediaTitleSource?.("Late transcript");
      if (claim === "accepted") {
        expect(onMediaTitleSource).toHaveBeenCalledExactlyOnceWith("Actual voice transcript");
      } else {
        expect(onMediaTitleSource).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["error", "timeout"] as const)(
    "surfaces a started ACP hook %s without trying another runtime",
    async (failure) => {
      vi.useFakeTimers();
      const started = createTestCheckpoint();
      const release = createDeferred();
      const effects: string[] = [];
      const onMediaTitleSource = vi.fn();
      const retained: unknown[] = [];
      const { runner } = createHookRunnerWithRegistry([
        {
          hookName: "reply_dispatch",
          pluginId: "first-runtime",
          priority: 10,
          timeoutMs: 5,
          handler: async (_event, context) => {
            retained.push(context);
            effects.push("first-runtime");
            started.resolve();
            if (failure === "timeout") {
              await release.promise;
            }
            throw new Error("ACP post hook failed");
          },
        },
        {
          hookName: "reply_dispatch",
          pluginId: "next-runtime",
          handler: async () => {
            effects.push("next-runtime");
          },
        },
      ]);
      hookMocks.runner.hasHooks.mockImplementation((name) => name === "reply_dispatch");
      hookMocks.runner.runReplyDispatch.mockImplementation(runner.runReplyDispatch);
      const replyResolver = vi.fn<InternalGetReplyFromConfig>(async () => {
        effects.push("ordinary-runtime");
        return { text: "replayed task" };
      });
      const pending = dispatch({
        ctx: { ...createHookCtx(), SessionKey: "agent:test:acp:hook-failure" },
        replyOptions: { onMediaTitleSource },
        replyResolver,
      });
      const outcome = pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await started.waitBefore(pending, "ACP runtime did not start");
        await vi.advanceTimersByTimeAsync(5);
        expect(await outcome).toBeInstanceOf(Error);
        expect(effects).toEqual(["first-runtime"]);
        expect(retained[0]).not.toHaveProperty("onMediaTitleSource");
        expect(onMediaTitleSource).not.toHaveBeenCalled();
        expect(replyResolver).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await outcome;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["local command target from ACP source", false, false],
    ["bound ACP reset tail", true, false],
    ["prepared bound ACP reset tail", true, true],
  ] as const)("scopes reply hooks to the prepared %s", async (_name, bound, prepared) => {
    const sourceKey = bound ? "agent:test:discord:channel:C1" : "agent:test:acp:source";
    const targetKey = bound ? "agent:test:acp:bound" : "agent:test:target";
    const runId = "dispatched-run";
    const onAgentRunStart = vi.fn(() => "reply-dispatch");
    const onPreparedAgentRunStart = vi.fn(() => "reply-dispatch");
    const dispatchRun: ReplyDispatchRun = {
      completionSource: "reply-dispatch",
      getResult: () => ({}),
    };
    const preparedStart = { runId, options: dispatchRun, transcriptStart: null };
    const userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
      input: { text: "source user turn" },
      target: () => undefined,
    });
    const sourceEntry = { sessionId: "source-session", updatedAt: Date.now() };
    const targetEntry = { sessionId: "target-session", updatedAt: Date.now() };
    sessionStoreMocks.entriesBySessionKey.set(sourceKey, sourceEntry);
    sessionStoreMocks.entriesBySessionKey.set(targetKey, targetEntry);
    if (bound) {
      sessionBindingMocks.resolveByConversation.mockReturnValue({
        bindingId: "bound-dispatch-kind",
        targetSessionKey: targetKey,
        targetKind: "session",
        status: "active",
        boundAt: Date.now(),
        conversation: { channel: "discord", accountId: "default", conversationId: "C1" },
      });
    }
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName, scope) => hookName === "reply_dispatch" && scope?.dispatchKind !== "agent",
    );
    hookMocks.runner.runReplyDispatch.mockImplementation(async (eventValue, contextValue) => {
      expect(eventValue).toMatchObject({ sessionKey: targetKey });
      expect(contextValue).toMatchObject({ dispatchKind: "acp" });
      const event = eventValue as { isTailDispatch?: boolean };
      if (event.isTailDispatch) {
        const context = contextValue as PluginHookReplyDispatchContext;
        expect(
          prepared
            ? context.onPreparedAgentRunStart?.(preparedStart)
            : context.onAgentRunStart?.(runId, undefined, dispatchRun),
        ).toBe("reply-dispatch");
        context.userTurnTranscriptRecorder?.replaceTextBeforePersistence?.("accepted user turn");
      }
      return event.isTailDispatch ? handledReply : undefined;
    });
    const replyResolver = vi.fn<InternalGetReplyFromConfig>(async (ctx, options) => {
      if (bound) {
        ctx.AcpDispatchTailAfterReset = true;
        return undefined;
      }
      expect(options?.onAgentRunStart?.(runId, undefined, dispatchRun)).toBe("reply-dispatch");
      return { text: "local reply" };
    });
    const ctx = discordCtx(
      sourceKey,
      !bound ? { CommandSource: "native", CommandTargetSessionKey: targetKey } : {},
    );
    const result = await dispatch({
      ctx,
      replyResolver,
      replyOptions: {
        ...(prepared ? { onPreparedAgentRunStart } : { onAgentRunStart }),
        userTurnTranscriptRecorder,
      },
    });
    expect(result.queuedFinal).toBe(true);
    if (!bound) {
      expect(hookMocks.runner.runReplyDispatch).not.toHaveBeenCalled();
    }
    if (prepared) {
      expectCalls([onPreparedAgentRunStart, [[preparedStart]]], [onAgentRunStart, []]);
    } else {
      expectCalls([onAgentRunStart, [[runId, undefined, dispatchRun]]]);
    }
    expect(userTurnTranscriptRecorder.message?.content).toBe(
      bound ? "accepted user turn" : "source user turn",
    );
  });

  it.each([
    { participation: false, helperResult: false },
    { participation: true, helperResult: false },
    { participation: true, helperResult: true },
  ])(
    "refuses restricted ACP takeover before invoking reply hooks (participation=$participation, helper result=$helperResult)",
    async ({ participation, helperResult }) => {
      const sessionKey = "agent:test:restricted-acp";
      const entry = {
        sessionId: "restricted-acp-session",
        updatedAt: Date.now(),
        acp: { backend: "acpx" },
      };
      sessionStoreMocks.entriesBySessionKey.set(sessionKey, entry);
      sessionStoreMocks.loadSessionStoreEntry.mockReturnValue(entry);
      sessionStoreMocks.loadSessionEntry.mockReturnValue(entry);
      hookMocks.runner.hasHooks.mockReturnValue(true);
      hookMocks.runner.runReplyDispatch.mockResolvedValue(handledReply);
      const dispatcher = createDispatcher();
      const replyResolver = vi.fn<InternalGetReplyFromConfig>();
      const guarded = { permissionMode: "guarded" as const, toolOverrides: { webSearch: false } };
      const onFailed = vi.fn<(error: unknown) => void>();

      const result = await dispatch({
        ctx: discordCtx(sessionKey),
        dispatcher,
        replyResolver,
        replyOptions: participation
          ? {
              ...(helperResult
                ? {
                    internalEventExecution: {
                      subagentCompletions: [],
                      onStarted: vi.fn(),
                      onTerminal: vi.fn(),
                      onFailed,
                    },
                  }
                : {}),
              operatorAuthority: createTestOperatorAuthority({
                canonicalIdentity: null,
                profileId: "participant",
                scopes: [],
                participationCeiling: {
                  kind: "send",
                  profileId: "participant",
                  sessionKey,
                  tools: ["read"],
                  permission: "workspace",
                  source: {
                    agentId: "main",
                    sessionId: "test",
                    lifecycleRevision: null,
                    creatorProfileId: "creator",
                    root: "/synthetic",
                  },
                },
              }),
            }
          : { admittedSessionSettings: guarded },
      });

      expect(hookMocks.runner.runReplyDispatch).not.toHaveBeenCalled();
      expect(replyResolver).not.toHaveBeenCalled();
      expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
        expect.objectContaining({
          isError: true,
          text: expect.stringContaining(
            participation
              ? "Participating inputs require the OpenClaw runtime"
              : "cannot enforce its permission or tool policy",
          ),
        }),
      );
      expect(result.queuedFinal).toBe(true);
      expect(onFailed.mock.calls).toEqual(
        helperResult ? [[new Error(PARTICIPATION_RUNTIME_ERROR)]] : [],
      );
    },
  );
});
let resetInboundDedupe: typeof import("./inbound-dedupe.js").resetInboundDedupe;
let runAfterReplyOperationClear: typeof import("../../sessions/session-controller.js").runAfterReplyOperationClear;
let resetSessionControllerForTest: typeof import("../../sessions/session-controller.test-support.js").testing.resetSessionControllerForTest;

const REPLY_RUN_FINALIZATION_SETTLE_TIMEOUT_MS = 60_000;
function pendingFinalDelivery(text: string, state: "prepared" | "delivered" = "prepared") {
  return {
    kind: "replayable" as const,
    text,
    createdAt: 1,
    intentId: "intent-1",
    deliveries: [{ id: "delivery-1", state }],
  };
}

function pendingFinalReply(text: string): ReplyPayload {
  return setReplyPayloadMetadata(
    { text },
    {
      pendingFinalDeliveryCompletion: {
        deliveryId: "delivery-1",
        intentId: "intent-1",
        sessionId: "session-1",
        ...dispatchMemorySessionScope,
      },
    },
  );
}

describe("dispatchReplyFromConfig reply_dispatch hook", () => {
  beforeEach(() => {
    describe0BeforeEach0();
    resetDeliverySettlementFixture();
  });

  const activeOperation = () =>
    expectDefined(getSessionControllerOperation("agent:test:session"), "dispatch reply operation");

  function dispatchInMemory(
    memory: Awaited<ReturnType<typeof createDispatchMemorySession>>,
    dispatcher: ReturnType<typeof createReplyDispatcher>,
    replies: ReplyPayload | ReplyPayload[],
    ctx = createHookCtx(),
  ) {
    return memory.run(() =>
      withReplyDispatcher({
        dispatcher,
        run: () =>
          dispatch({
            ctx: { ...ctx, SessionKey: memory.scope.sessionKey },
            dispatcher,
            replyResolver: async () => replies,
          }),
      }),
    );
  }

  function createPendingSession(text: string, state: "prepared" | "delivered" = "prepared") {
    hookMocks.runner.hasHooks.mockReturnValue(false);
    return createDispatchMemorySession({
      sessionId: "session-1",
      updatedAt: 1,
      pendingFinalDelivery: pendingFinalDelivery(text, state),
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
    resetSessionControllerForTest();
    resetInboundDedupe();
    vi.useRealTimers();
    clearAgentHarnesses();
  });

  it("admits a fresh visible channel session with its required sandbox", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(false);
    const sessionKey = "agent:test:discord:channel:required-fresh";
    sessionStoreMocks.currentEntry = undefined;
    sessionStoreMocks.entriesBySessionKey.delete(sessionKey);
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "channel-writer",
      scopes: ["operator.write"],
      rolePolicy: { sessionAccessCap: "none", sandboxRequired: true, agents: ["test"] },
    });
    const replyResolver = vi.fn<InternalGetReplyFromConfig>(async () => ({ text: "accepted" }));
    const result = await dispatch({
      ctx: { ...createHookCtx(), SessionKey: sessionKey },
      replyOptions: { operatorAuthority },
      replyResolver,
    });
    expect(result.queuedFinal).toBe(true);
    expect(replyResolver).toHaveBeenCalledOnce();
  });

  it.each(["agent-not-in-role", "sandbox-required", "send-policy-denied", "allowed"] as const)(
    "applies the frozen channel role at dispatch admission: %s",
    async (scenario) => {
      hookMocks.runner.hasHooks.mockReturnValue(false);
      const entries = await vi.importActual<
        typeof import("../../config/sessions/session-accessor.sqlite-entry.js")
      >("../../config/sessions/session-accessor.sqlite-entry.js");
      const sessionKey = "agent:test:session";
      const entry = { sessionId: "session-1", updatedAt: 1 };
      entries.replaceSessionEntrySync({ storePath: mockSessionStorePath, sessionKey }, entry);
      sessionStoreMocks.currentEntry = entry;
      const operatorAuthority = createTestOperatorAuthority({
        profileId: "channel-writer",
        scopes: ["operator.write"],
        rolePolicy: {
          sessionAccessCap: "none",
          sandboxRequired: scenario === "sandbox-required",
          agents:
            scenario === "agent-not-in-role" || scenario === "send-policy-denied"
              ? ["main"]
              : ["test"],
        },
      });
      const replyResolver = vi.fn<InternalGetReplyFromConfig>(async () => ({ text: "accepted" }));
      const dispatcher = createDispatcher();
      const pending = dispatch({
        dispatcher,
        replyResolver,
        replyOptions: { operatorAuthority },
        ...(scenario === "send-policy-denied"
          ? { cfg: { ...emptyConfig, session: { sendPolicy: { default: "deny" as const } } } }
          : {}),
      });
      if (scenario === "allowed") {
        expect((await pending).queuedFinal).toBe(true);
        expect(replyResolver).toHaveBeenCalledOnce();
      } else if (scenario === "send-policy-denied") {
        expect(await pending).toMatchObject({
          queuedFinal: false,
          deliberateSilentTerminalReply: true,
        });
        expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
        expect(replyResolver).not.toHaveBeenCalled();
      } else {
        expect((await pending).queuedFinal).toBe(true);
        expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
          text: expect.stringContaining(
            scenario === "agent-not-in-role"
              ? "does not include this agent"
              : "requires a sandboxed session",
          ),
          isError: true,
        });
        expect(replyResolver).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["allow-live", "wait", "database-replaced", "cancelled", "reset"] as const)(
    "retains the accepted input and physical owner across independent %s mutation",
    async (scenario) => {
      hookMocks.runner.hasHooks.mockReturnValue(false);
      const entries = await vi.importActual<
        typeof import("../../config/sessions/session-accessor.sqlite-entry.js")
      >("../../config/sessions/session-accessor.sqlite-entry.js");
      const sessionKey = "agent:test:session";
      const entry = { sessionId: "session-1", updatedAt: 1 };
      entries.replaceSessionEntrySync({ storePath: mockSessionStorePath, sessionKey }, entry);
      sessionStoreMocks.currentEntry = entry;
      const captured = createTestCheckpoint();
      const release = createDeferred();
      const abort = new AbortController();
      const reset = createAgentRunDirectAbortError("reset");
      const operatorAuthority = createTestOperatorAuthority({
        profileId: "retry-operator",
        scopes: ["operator.write"],
      });
      let paused = false;
      sessionStoreMocks.databaseEntryLoader = async (...args) => {
        const current = await entries.loadSessionEntryForAdmission(...args);
        if (!paused) {
          paused = true;
          captured.resolve();
          await release.promise;
        }
        return current;
      };
      const dispatcher = createDispatcher();
      const replyResolver = vi.fn<InternalGetReplyFromConfig>(async () => ({
        text: "Accepted prompt completed",
      }));
      const pending = dispatch({
        dispatcher,
        replyResolver,
        replyOptions: { operatorAuthority, abortSignal: abort.signal },
      });
      let mutation: Promise<unknown> | undefined;
      try {
        await captured.waitBefore(pending, "Admission did not reach state read");
        if (scenario === "reset") {
          abort.abort(reset);
          release.resolve();
          await expect(pending).rejects.toBe(reset);
          expect(replyResolver).not.toHaveBeenCalled();
          expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
          return;
        }
        mutation = runSessionMutation({
          scope: mockSessionStorePath,
          identities: [sessionKey],
          kind: "read-marker",
          policy: scenario === "allow-live" ? "allow-live" : "wait",
          run: async () => {
            if (scenario === "cancelled") {
              abort.abort();
            }
            if (scenario === "database-replaced") {
              const { closeOpenClawAgentDatabasesAsync } = await vi.importActual<
                typeof import("../../state/openclaw-agent-db.js")
              >("../../state/openclaw-agent-db.js");
              await closeOpenClawAgentDatabasesAsync();
              entries.replaceSessionEntrySync(
                { storePath: mockSessionStorePath, sessionKey },
                entry,
              );
            }
          },
        });
        release.resolve();
        if (scenario === "database-replaced") {
          await expect(pending).rejects.toThrow(/Session store.*changed/);
          expect(replyResolver).not.toHaveBeenCalled();
        } else if (scenario === "cancelled") {
          await pending.catch((error: unknown) => {
            expect(error).toBeInstanceOf(Error);
          });
          expect(abort.signal.aborted).toBe(true);
          expect(replyResolver).not.toHaveBeenCalled();
        } else {
          const result = await pending;
          expect(result.queuedFinal).toBe(true);
          expect(replyResolver).toHaveBeenCalledOnce();
          expect(dispatcher.sendFinalReply).toHaveBeenCalledExactlyOnceWith({
            text: "Accepted prompt completed",
          });
        }
        await mutation;
      } finally {
        release.resolve();
        sessionStoreMocks.databaseEntryLoader = undefined;
        await Promise.allSettled([pending, mutation]);
      }
    },
  );

  it("retries a deferred restart event without resolving its retired source", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(false);
    vi.spyOn(turnAdmission, "admitReplyTurn").mockResolvedValueOnce({
      status: "skipped",
      reason: "active-run",
    });
    const dispatcher = createDispatcher();
    const replyResolver = vi.fn<InternalGetReplyFromConfig>(async (_ctx, options) => {
      const input = readReplySourceInput(options);
      if (!input) {
        throw new Error("Expected the admitted event source");
      }
      updateSessionControllerSourcePolicy(input, { mode: "followup" });
      return { text: "resumed once" };
    });
    const request = {
      ctx: buildTestCtx({
        Provider: "webchat",
        Surface: "webchat",
        SessionKey: "agent:main:restart-event",
        MessageSid: "restart-event",
        InternalTurnSource: "event",
        InputProvenance: { kind: "internal_system" as const, sourceTool: "restart" },
      }),
      cfg: emptyConfig,
      dispatcher,
      replyResolver,
      replyOptions: { internalEventExecution: { onStarted() {}, onTerminal() {} } },
    };
    await expect(dispatchReplyFromConfig(request)).resolves.toMatchObject({ queuedFinal: false });
    expect(replyResolver).not.toHaveBeenCalled();
    await dispatchReplyFromConfig(request);
    await dispatchReplyFromConfig(request);
    expect(replyResolver).toHaveBeenCalledOnce();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "resumed once" });
  });

  it("preserves the prepared store owner for ACP metadata", async () => {
    const cfg = {
      agents: { ownership: "explicit" as const, entries: { qa: {}, beta: {} } },
    };
    const { resolveSessionStorePathForAcp } = await vi.importActual<
      typeof import("../../acp/runtime/session-meta-store.js")
    >("../../acp/runtime/session-meta-store.js");
    await acpMocks.readAcpSessionMeta.withImplementation(
      (params) => {
        resolveSessionStorePathForAcp({ ...params, cfg: params.cfg ?? cfg });
        return null;
      },
      async () => {
        const result = await dispatch({
          ctx: { ...createHookCtx(), SessionKey: "agent:beta:main", AgentId: "qa" },
          cfg,
          replyResolver: async () => ({ text: "selected owner reply" }),
        });
        expect(result.queuedFinal).toBe(true);
      },
    );
  });

  it("still applies send-policy deny after an unhandled plugin dispatch", async () => {
    hookMocks.runner.runReplyDispatch.mockResolvedValue({
      handled: false,
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    } satisfies PluginHookReplyDispatchResult);
    const dispatcher = createDispatcher();

    const result = await dispatch({
      cfg: { ...emptyConfig, session: { sendPolicy: { default: "deny" } } },
      dispatcher,
      replyResolver: async () => ({ text: "model reply" }),
    });

    expect(hookMocks.runner.runReplyDispatch).toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).not.toHaveBeenCalled();
    expect(result).toEqual({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
      sendPolicyDenied: true,
      deliberateSilentTerminalReply: true,
    });
  });

  it("keeps admitted session settings owner-private from takeover hooks", async () => {
    const admittedSessionSettings = {
      permissionMode: "guarded" as const,
      toolOverrides: { webSearch: false, mcpToolsDeny: { github: ["delete_issue"] } },
    };
    hookMocks.runner.runReplyDispatch.mockResolvedValue(handledReply);
    const replyResolver = vi.fn(async (_ctx, options) => {
      expect(options?.admittedSessionSettings).toEqual(admittedSessionSettings);
      return { text: "model reply" } satisfies ReplyPayload;
    });

    await dispatch({
      replyOptions: { admittedSessionSettings },
      replyResolver,
    });

    expect(hookMocks.runner.runReplyDispatch).not.toHaveBeenCalled();
    expect(admittedSessionSettings.toolOverrides.mcpToolsDeny.github).toEqual(["delete_issue"]);
    expect(replyResolver).toHaveBeenCalledOnce();
  });

  it("clears pending final delivery when a later queued final succeeds", async () => {
    vi.useFakeTimers();
    const memory = await createPendingSession("durable reply");
    const hookStarted = createDeferred();
    const deliver = vi.fn().mockResolvedValue(undefined);
    let hookCalls = 0;
    const dispatcher = createReplyDispatcher({
      deliver,
      beforeDeliver: (payload) => {
        if (++hookCalls === 1) {
          hookStarted.resolve();
          return new Promise<never>(() => {});
        }
        return payload;
      },
    });
    const result = dispatchInMemory(
      memory,
      dispatcher,
      [{ text: "first" }, pendingFinalReply("durable reply")],
      { ...createHookCtx(), InputProvenance: { kind: "internal_system" } },
    );
    await hookStarted.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    await result;
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "durable reply" }),
      expect.objectContaining({ kind: "final" }),
    );
    expect(memory.read()?.pendingFinalDelivery).toBeUndefined();
  });

  const createNoSendFailure = (retryable = true) =>
    new PlatformMessageNotDispatchedError("offline", { cause: new Error("offline"), retryable });
  const createPartialDelivery = () =>
    Object.assign(new Error("partial delivery", { cause: createNoSendFailure() }), {
      code: "CHANNEL_PARTIAL_DELIVERY",
      deliveryResult: { visibleReplySent: true },
    });

  it.each([
    ["nested partial envelope", new Error("partial", { cause: createPartialDelivery() }), false],
    ["observer-attached delivery evidence", createNoSendFailure(), true],
  ] as const)("reconciles pending final delivery after %s", async (name, error, preserve) => {
    const pending = pendingFinalDelivery("recoverable final reply");
    const memory = await createPendingSession("recoverable final reply");
    const dispatcher = createReplyDispatcher({
      deliver: async () => {
        throw error;
      },
      onError: () => {
        if (name.startsWith("observer")) {
          Object.assign(error, { visibleReplySent: true });
        }
      },
    });
    await dispatchInMemory(memory, dispatcher, pendingFinalReply("recoverable final reply"));
    expect(memory.read()?.pendingFinalDelivery).toMatchObject({
      ...pending,
      deliveries: [{ id: "delivery-1", state: preserve ? "prepared" : "unknown" }],
    });
  });

  it.each(["prepared", "delivered"] as const)(
    "clears %s final custody after pre-delivery cancellation",
    async (state) => {
      const memory = await createPendingSession("policy-suppressed reply", state);
      const deliver = vi.fn().mockResolvedValue(undefined);
      const dispatcher = createReplyDispatcher({
        deliver,
        beforeDeliver: (payload) =>
          state === "delivered" && payload.text === "policy-suppressed reply" ? payload : null,
      });

      const result = await dispatchInMemory(
        memory,
        dispatcher,
        pendingFinalReply("policy-suppressed reply"),
      );
      const receipt = await dispatcher.waitForIdle();
      expect(memory.read()?.pendingFinalDelivery).toBeUndefined();

      expect(result.queuedFinal).toBe(true);
      expect(deliver).not.toHaveBeenCalled();
      expect(receipt?.counts.final).toMatchObject({
        delivered: 0,
        cancelled: 2,
        failedBeforeSend: 0,
      });
      expect(result.noVisibleReplyFallbackDelivered).toBeUndefined();
      expect(result.noVisibleReplyFallbackEligible).toBe(true);
    },
  );

  it("delivers a generated final reply before queued follow-up admission", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(false);
    const deliveryOrder: string[] = [];
    const deliver = vi.fn(async () => {
      deliveryOrder.push("final");
    });
    const dispatcher = createReplyDispatcher({ deliver });
    let queuedOperation: ReturnType<typeof createReplyOperation> | undefined;
    let queuedClaim: Awaited<ReturnType<typeof submitSessionControllerTask>> | undefined;
    const queued = createDeferred();

    try {
      const result = await dispatch({
        dispatcher,
        replyResolver: async () => {
          const operation = activeOperation();
          operation.fail("run_failed", new Error("provider failed"));
          runAfterReplyOperationClear(operation, () => {
            void submitSessionControllerTask(operation.key, {
              target: captureSessionTarget({
                storeScope: mockSessionStorePath,
                sessionKey: operation.key,
              }),
              start: (claim) => {
                deliveryOrder.push("followup");
                queuedClaim = claim;
                queuedOperation = createReplyOperation({
                  sessionKey: operation.key,
                  sessionId: "queued-session",
                  resetTriggered: false,
                  mailboxClaim: claim,
                });
                queued.resolve();
              },
            }).catch(queued.reject);
          });
          return { text: "first reply" };
        },
      });

      expect(result.queuedFinal).toBe(true);
      expect(deliver).toHaveBeenCalledExactlyOnceWith({ text: "first reply" }, { kind: "final" });
      await queued.promise;
      expect(queuedOperation).toBeDefined();
      expect(deliveryOrder).toEqual(["final", "followup"]);
      expect(getSessionControllerOperation("agent:test:session")).toBe(queuedOperation);
    } finally {
      dispatcher.markComplete();
      queuedOperation?.complete();
      if (queuedClaim) {
        releaseSessionControllerClaim(queuedClaim);
        await queuedClaim.settlement.promise;
      }
    }
  });

  it("keeps bounded TTS fallback work alive past the default finalization lease", async () => {
    vi.useFakeTimers();
    const tts = createDispatchGate();
    const dispatcher = createDispatcher();
    hookMocks.runner.hasHooks.mockReturnValue(false);
    ttsMocks.maybeApplyTtsToPayload.mockImplementation(async (paramsUnknown: unknown) => {
      await tts.wait();
      return (paramsUnknown as { payload: ReplyPayload }).payload;
    });

    try {
      const dispatchPromise = dispatch({
        dispatcher,
        replyResolver: async () => {
          activeOperation().freezeAbort();
          return { text: "reply with slow TTS" };
        },
      });

      await tts.started;
      await vi.advanceTimersByTimeAsync(REPLY_RUN_FINALIZATION_SETTLE_TIMEOUT_MS);

      const active = getSessionControllerOperation("agent:test:session");
      expect(active).toBeDefined();
      expect(active?.result).toBeNull();
      expect(await requestCurrentSessionStop("agent:test:session")).toBe(false);

      tts.resolve();
      await expect(dispatchPromise).resolves.toMatchObject({ queuedFinal: true });
      expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "reply with slow TTS" });
      expect(getSessionControllerOperation("agent:test:session")).toBeUndefined();
    } finally {
      tts.resolve();
      await vi.runOnlyPendingTimersAsync();
    }
  });

  const repeatedReply = {
    text: "repeat once",
    mediaUrls: ["file:///tmp/repeat.png"],
    channelData: { telegram: { parseMode: "MarkdownV2" } },
  } satisfies ReplyPayload;
  it.each([
    {
      name: "equivalent copies with an explicit false video marker",
      replies: [repeatedReply, { ...repeatedReply }, { ...repeatedReply, videoAsNote: false }],
      count: 1,
    },
    {
      name: "different native locations",
      replies: [
        { location: { latitude: 1, longitude: 2 } },
        { location: { latitude: 3, longitude: 4 } },
      ],
      count: 2,
    },
    {
      name: "normal and round videos sharing the same media",
      replies: [
        { mediaUrl: "file:///tmp/reply.mp4" },
        { mediaUrl: "file:///tmp/reply.mp4", videoAsNote: true },
      ],
      count: 2,
    },
  ] satisfies Array<{ name: string; replies: ReplyPayload[]; count: number }>)(
    "deduplicates final payloads: $name",
    async ({ replies, count }) => {
      hookMocks.runner.hasHooks.mockReturnValue(false);
      const dispatcher = createDispatcher();
      const result = await dispatch({ dispatcher, replyResolver: async () => replies });
      expect(result.queuedFinal).toBe(true);
      expect(dispatcher.sendFinalReply).toHaveBeenCalledTimes(count);
      for (const [index, reply] of replies.slice(0, count).entries()) {
        expect(dispatcher.sendFinalReply).toHaveBeenNthCalledWith(index + 1, reply);
      }
    },
  );
});
