import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentHarness } from "../../agents/harness/registry.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { AcpRuntimeEvent } from "../../plugin-sdk/acp-runtime.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { completeAcpSessionFixture } from "./dispatch-from-config.acp-fixture.test-support.js";
import {
  acpManagerRuntimeMocks,
  acpMocks,
  hookMocks,
  internalHookMocks,
  mocks,
  mockSessionStorePath,
  noAbortResult,
  resetPluginTtsAndThreadMocks,
  sessionBindingMocks,
  sessionStoreMocks,
  setDiscordTestRegistry,
} from "./dispatch-from-config.shared.test-harness.js";
import { createAcpRuntime } from "./dispatch-from-config.test-support.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

let dispatchReplyFromConfig: typeof import("./dispatch-from-config.js").dispatchReplyFromConfig;
let tryDispatchAcpReplyHook: typeof import("../../plugin-sdk/acpx.js").tryDispatchAcpReplyHook;
let resetInboundDedupe: typeof import("./inbound-dedupe.js").resetInboundDedupe;
let controllerTesting: typeof import("../../sessions/session-controller.test-support.js").testing;
let AcpSessionManager: typeof import("../../acp/control-plane/manager.core.js").AcpSessionManager;
let acpManagerDeps: typeof import("../../acp/control-plane/manager.types.js").DEFAULT_DEPS;

const hooks = hookMocks.runner;
const store = sessionStoreMocks;

const cfg = {
  agents: {
    defaults: {
      model: {
        primary: "openai-codex/gpt-5.4",
      },
    },
  },
  acp: { enabled: true, dispatch: { enabled: true } },
  session: { sendPolicy: { default: "allow" } },
} as OpenClawConfig;

describe("dispatchReplyFromConfig ACP visible replies", () => {
  beforeAll(async () => {
    ({ dispatchReplyFromConfig } = await import("./dispatch-from-config.js"));
    ({ tryDispatchAcpReplyHook } = await import("../../plugin-sdk/acpx.js"));
    ({ resetInboundDedupe } = await import("./inbound-dedupe.js"));
    ({ testing: controllerTesting } =
      await import("../../sessions/session-controller.test-support.js"));
    ({ AcpSessionManager } = await import("../../acp/control-plane/manager.core.js"));
    ({ DEFAULT_DEPS: acpManagerDeps } = await import("../../acp/control-plane/manager.types.js"));
  });

  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    setDiscordTestRegistry();
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      deliveryDefaults: { visibleReplies: "message_tool" },
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: vi.fn(async () => ({}) as never),
    });
    controllerTesting.resetSessionControllerForTest();
    resetInboundDedupe();
    resetPluginTtsAndThreadMocks();
    mocks.tryFastAbortFromMessage.mockResolvedValue(noAbortResult);
    for (const mock of [...Object.values(hooks), ...Object.values(acpMocks)]) {
      mock.mockReset();
    }
    const manager = new AcpSessionManager({
      ...acpManagerDeps,
      prepareSessionControlRead: async (params) => {
        const readCurrent = async () => {
          params.assertCurrent?.();
          const session = completeAcpSessionFixture(acpMocks.readAcpSessionEntry(params), {
            ...params,
            storePath: sessionStoreMocks.resolveSessionStorePathCore(),
          });
          if (!session) {
            throw new Error(`Expected ACP session fixture: ${params.sessionKey}`);
          }
          return { session, entry: session.entry };
        };
        return {
          initialRead: await readCurrent(),
          readCurrent,
          assertCurrent: () => params.assertCurrent?.(),
          release: () => {},
        };
      },
    });
    acpManagerRuntimeMocks.getAcpSessionManager.mockReturnValue(manager);
    internalHookMocks.createInternalHookEvent.mockReset().mockImplementation((p) => p as never);
    internalHookMocks.triggerInternalHook.mockReset();
    store.currentEntry = undefined;
    store.entriesBySessionKey.clear();
    for (const load of [store.loadSessionEntry, store.loadSessionStoreEntry]) {
      load.mockReset().mockImplementation((scope: { sessionKey?: string }) =>
        scope.sessionKey ? store.entriesBySessionKey.get(scope.sessionKey) : undefined,
      );
    }
    store.resolveSessionStorePathCore.mockReset().mockReturnValue(mockSessionStorePath);
    sessionBindingMocks.listBySession.mockReset().mockReturnValue([]);
    sessionBindingMocks.resolveByConversation.mockReset().mockReturnValue(null);
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it.each([
    {
      name: "ACP-keyed bound session",
      proofCase: "acp-keyed",
      sessionKey: "agent:codex:acp:telegram-bound-1",
      entry: {
        sessionId: "acp-session-keyed",
        updatedAt: 1,
      } satisfies SessionEntry,
    },
    {
      name: "non-ACP key with stored entry.acp metadata",
      proofCase: "entry.acp-metadata",
      sessionKey: "agent:main:telegram:direct:bound-meta-1",
      entry: {
        sessionId: "acp-session-meta",
        updatedAt: 1,
        acp: {
          backend: "acpx",
          agent: "codex",
          runtimeSessionName: "runtime:telegram-meta-1",
          mode: "persistent",
          state: "idle",
          lastActivityAt: 1,
        },
      } satisfies SessionEntry,
    },
    {
      name: "non-ACP key with separate readAcpSessionMetaForEntryAsync metadata only",
      proofCase: "split-acp-metadata",
      sessionKey: "agent:main:telegram:direct:bound-split-meta-1",
      entry: {
        sessionId: "acp-session-split-meta",
        updatedAt: 1,
      } satisfies SessionEntry,
      splitMeta: true,
    },
    {
      name: "incognito non-ACP key with memory-owned readAcpSessionEntryAsync metadata",
      proofCase: "incognito-split-acp-metadata",
      sessionKey: "agent:main:dashboard:incognito-telegram-split-meta-1",
      entry: {
        sessionId: "acp-session-incognito-meta",
        updatedAt: Date.now(),
      } satisfies SessionEntry,
      incognitoSplitMeta: true,
    },
  ])(
    "delivers a normal follow-up ACP reply to telegram direct chat for $name",
    async ({ proofCase, sessionKey, entry, splitMeta, incognitoSplitMeta }) => {
      store.entriesBySessionKey.set(sessionKey, entry);
      const acpMeta = {
        backend: "acpx",
        agent: "codex",
        runtimeSessionName: `runtime:${proofCase}`,
        mode: "persistent" as const,
        state: "idle" as const,
        lastActivityAt: 1,
      };
      acpMocks.readAcpSessionMetaForEntryAsync.mockImplementation(async (params) =>
        splitMeta && params.sessionKey === sessionKey ? acpMeta : undefined,
      );
      acpMocks.readAcpSessionEntry.mockImplementation((params: { sessionKey: string }) =>
        params.sessionKey === sessionKey
          ? completeAcpSessionFixture(
              { entry, acp: acpMeta },
              { sessionKey, storePath: mockSessionStorePath },
            )
          : null,
      );

      const runtime = createAcpRuntime([]);
      runtime.runTurn.mockImplementation(async function* () {
        yield {
          type: "text_delta",
          text: "Visible ACP follow-up reply",
          stream: "output",
        } as AcpRuntimeEvent;
        yield { type: "done" } as AcpRuntimeEvent;
      });
      acpMocks.requireAcpRuntimeBackend.mockReturnValue({ id: "acpx", runtime });

      const observedHooks: Array<{
        sessionKey?: string;
        sourceReplyDeliveryMode?: string;
        suppressUserDelivery?: boolean;
      }> = [];
      hooks.hasHooks.mockReset().mockImplementation((name?: string) => name === "reply_dispatch");
      hooks.runReplyDispatch.mockReset().mockImplementation(async (event: unknown, ctx: unknown) => {
        const typedEvent = event as {
          sessionKey?: string;
          sourceReplyDeliveryMode?: string;
          suppressUserDelivery?: boolean;
        };
        observedHooks.push({
          sessionKey: typedEvent.sessionKey,
          sourceReplyDeliveryMode: typedEvent.sourceReplyDeliveryMode,
          suppressUserDelivery: typedEvent.suppressUserDelivery,
        });
        return (await tryDispatchAcpReplyHook(event as never, ctx as never)) ?? undefined;
      });

      const deliveredReplies: Array<{ text?: string }> = [];
      const dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          deliveredReplies.push({ text: payload.text });
        },
      });
      const ctx = buildTestCtx({
        Provider: "telegram",
        Surface: "telegram",
        OriginatingChannel: "telegram",
        ChatType: "direct",
        AccountId: "default",
        From: "telegram:123456",
        To: "telegram:123456",
        SessionKey: sessionKey,
        Body: "follow up question",
        BodyForAgent: "follow up question",
      });

      const result = await dispatchReplyFromConfig({
        ctx,
        cfg,
        dispatcher,
      });

      console.info(
        `[acp-visible-replies-proof] case=${JSON.stringify(proofCase)} channel=telegram backend=acpx effectiveReplyMode=${observedHooks[0]?.sourceReplyDeliveryMode} suppressUserDelivery=${observedHooks[0]?.suppressUserDelivery} delivered=${JSON.stringify(deliveredReplies.map((r) => r.text))}`,
      );

      expect(observedHooks).toHaveLength(1);
      expect(observedHooks[0]).toEqual({
        sessionKey,
        sourceReplyDeliveryMode: "automatic",
        suppressUserDelivery: false,
      });
      expect(result.queuedFinal).toBe(true);
      expect(result.counts.final).toBe(1);
      expect(deliveredReplies).toEqual([{ text: "Visible ACP follow-up reply" }]);
      if (splitMeta) {
        expect(acpMocks.readAcpSessionMetaForEntryAsync).toHaveBeenCalledWith({
          cfg,
          agentId: "main",
          sessionKey,
          entry,
        });
      }
      if (incognitoSplitMeta) {
        expect(acpMocks.readAcpSessionMetaForEntryAsync).not.toHaveBeenCalled();
        expect(acpMocks.readAcpSessionEntry).toHaveBeenCalledWith(
          expect.objectContaining({
            cfg,
            agentId: "main",
            sessionKey,
            clone: false,
          }),
        );
      }
    },
  );

  it("reuses the loaded session row without calling readAcpSessionEntryAsync for an ordinary persisted DM", async () => {
    const sessionKey = "agent:main:telegram:direct:ordinary-non-acp-1";
    const entry: SessionEntry = {
      sessionId: "native-session-1",
      updatedAt: 1,
    };
    store.entriesBySessionKey.set(sessionKey, entry);
    acpMocks.readAcpSessionMetaForEntryAsync.mockResolvedValue(undefined);
    acpMocks.readAcpSessionEntry.mockReturnValue(null);

    const observedHooks: Array<{
      sessionKey?: string;
      sourceReplyDeliveryMode?: string;
      suppressUserDelivery?: boolean;
    }> = [];
    hooks.hasHooks.mockReset().mockImplementation((name?: string) => name === "reply_dispatch");
    hooks.runReplyDispatch.mockReset().mockImplementation(async (event: unknown) => {
      const typedEvent = event as {
        sessionKey?: string;
        sourceReplyDeliveryMode?: string;
        suppressUserDelivery?: boolean;
      };
      observedHooks.push({
        sessionKey: typedEvent.sessionKey,
        sourceReplyDeliveryMode: typedEvent.sourceReplyDeliveryMode,
        suppressUserDelivery: typedEvent.suppressUserDelivery,
      });
      return { handled: true, queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    });

    const dispatcher = createReplyDispatcher({
      deliver: async () => {},
    });
    const ctx = buildTestCtx({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "direct",
      AccountId: "default",
      From: "telegram:123456",
      To: "telegram:123456",
      SessionKey: sessionKey,
      Body: "hello",
      BodyForAgent: "hello",
    });

    await dispatchReplyFromConfig({ ctx, cfg, dispatcher });

    expect(acpMocks.readAcpSessionMetaForEntryAsync).toHaveBeenCalledTimes(1);
    expect(acpMocks.readAcpSessionMetaForEntryAsync).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      sessionKey,
      entry,
    });
    expect(
      acpMocks.readAcpSessionEntry.mock.calls.filter(([params]) => params.clone === false),
    ).toEqual([]);
    expect(observedHooks).toEqual([
      {
        sessionKey,
        sourceReplyDeliveryMode: "message_tool_only",
        suppressUserDelivery: true,
      },
    ]);
  });
});
