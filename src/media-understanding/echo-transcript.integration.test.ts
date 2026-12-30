import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { onTrustedMessageAuditEventForTest as onTrustedMessageAuditEvent } from "../audit/message-audit-events.test-support.js";
import type { MsgContext } from "../auto-reply/templating.js";
import {
  copyConversationBindingRouteFacts,
  resolveConversationBindingSelection,
  withConversationBindingRouteFacts,
} from "../channels/conversation-binding-route-facts.js";
import { recordInboundSession } from "../channels/session.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  listSessionEntriesCore,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { installDeliveryQueueTmpDirHooks } from "../infra/outbound/delivery-queue.test-helpers.js";
import {
  registerSessionBindingAdapterV2,
  testing as sessionBindingTesting,
} from "../infra/outbound/session-binding-service.js";
import type {
  ConversationRef,
  SessionBindingRecord,
} from "../infra/outbound/session-binding.types.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { transcribeFirstAudio } from "./audio-preflight.js";
import { sendTranscriptEcho } from "./echo-transcript.js";

const runCapabilityMock = vi.hoisted(() => vi.fn());

vi.mock("./runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runner.js")>()),
  buildProviderRegistry: () => new Map(),
  runCapability: (...args: unknown[]) => runCapabilityMock(...args),
}));

describe("Telegram transcript echo durable ownership", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  const sendText = vi.fn();

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
    sendText.mockReset().mockResolvedValue({ channel: "telegram", messageId: "echo-fixture" });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            messaging: {
              inferTargetChatType: ({ to }) => (to.includes("-100") ? "group" : "direct"),
              prepareConversationRouteOwnersAsync: async (inputs) =>
                inputs.map(({ cfg, conversation }) => () => ({
                  kind: "agent",
                  agentId:
                    (conversation.threadId === "77" &&
                      cfg.channels?.telegram?.direct?.["123"]?.topics?.["77"]?.agentId) ||
                    "alpha",
                })),
            },
            outbound: {
              deliveryMode: "direct",
              sendText: async (params) => {
                await params.onPlatformSendDispatch?.();
                return await sendText(params);
              },
            },
          }),
        },
      ]),
    );
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    sessionBindingTesting.resetSessionBindingAdaptersForTests();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
  });

  function ingressRoute(sessionKey: string, target?: string) {
    const conversation = {
      channel: "telegram",
      accountId: "account-fixture",
      conversationId: "123",
    };
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "alpha";
    return withConversationBindingRouteFacts(
      { sessionKey, agentId },
      target === "unavailable"
        ? { kind: "unavailable" }
        : resolveConversationBindingSelection(target ? bindingTo(target, conversation) : null),
      agentId,
      conversation,
    );
  }

  function bindingTo(target: string, conversation: ConversationRef): SessionBindingRecord {
    return {
      bindingId: "binding-fixture",
      targetSessionKey: target,
      targetKind: "session",
      conversation,
      status: "active",
      boundAt: 1,
    };
  }

  function registerBindings(readTarget: () => string | undefined) {
    registerSessionBindingAdapterV2({
      version: 2,
      channel: "telegram",
      accountId: "account-fixture",
      listBySession: () => [],
      listBySessionAsync: async () => [],
      inspectByConversationAsync: async () => null,
      touchAsync: async () => {},
      inspectByConversationsAsync: async () => ({
        bindings: [],
        inspect: () => [],
        assertCurrent: () => {},
        dispose: () => {},
      }),
      resolveByConversation: () => null,
      resolveByConversationAsync: async (conversation) => {
        const target = readTarget();
        return target ? bindingTo(target, conversation) : null;
      },
      assertCurrent: () => {},
    });
  }

  function echo(overrides: Partial<MsgContext> = {}, cfg: OpenClawConfig = {}) {
    const ctx: MsgContext = {
      Provider: "telegram",
      AccountId: "account-fixture",
      OriginatingTo: "telegram:-100123:topic:7",
      MessageThreadId: 7,
      MessageSid: "42",
      ...overrides,
    };
    if (ctx.SessionKey) {
      const route = ingressRoute(ctx.SessionKey);
      ctx.AgentId = route.agentId;
      copyConversationBindingRouteFacts(route, ctx);
    }
    return sendTranscriptEcho({ cfg, ctx, transcript: "identical synthetic transcript" });
  }

  it("sends once for concurrent processing and a replay after completion", async () => {
    const started = createDeferred();
    const finish = createDeferred<{ channel: "telegram"; messageId: string }>();
    sendText.mockImplementationOnce(async () => {
      started.resolve();
      return await finish.promise;
    });

    const first = echo({ OriginatingTo: "telegram:group:-100123:topic:7" });
    await Promise.race([
      started.promise,
      first.then(() => {
        throw new Error("echo returned before reaching the fake adapter");
      }),
    ]);
    try {
      await echo();
      expect(sendText).toHaveBeenCalledOnce();
    } finally {
      finish.resolve({ channel: "telegram", messageId: "first-echo" });
      await first;
    }

    await echo({ OriginatingTo: "telegram:-100123" });
    await echo({ OriginatingTo: "telegram:-100123:direct-topic:7" });
    expect(sendText).toHaveBeenCalledOnce();
  });

  async function recordedEchoes(cfg: OpenClawConfig) {
    const recorded: string[] = [];
    for (const agentId of ["alpha", "beta"]) {
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
      for (const { sessionKey, entry } of listSessionEntriesCore({ agentId, storePath })) {
        const scope = { agentId, sessionId: entry.sessionId, sessionKey, storePath };
        const echoes = (await loadTranscriptEvents(scope)).filter((event) =>
          JSON.stringify(event).includes("identical synthetic transcript"),
        );
        recorded.push(...echoes.map(() => sessionKey));
      }
    }
    return recorded;
  }

  const creator = { type: "human", source: "channel", id: "123", label: "Member" } as const;

  async function startTurn(cfg: OpenClawConfig, sessionKey: string) {
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "alpha";
    const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
    expect(listSessionEntriesCore({ agentId, storePath })).toEqual([]);
    await recordInboundSession({
      storePath,
      sessionKey,
      ctx: {
        Provider: "telegram",
        AccountId: "account-fixture",
        SessionKey: sessionKey,
        SessionCreation: { via: "channel", actor: creator, sandbox: "required" },
      },
      onRecordError: (error) => {
        throw error;
      },
    });
    return listSessionEntriesCore({ agentId, storePath })[0]?.entry;
  }

  function multiAgentConfig(topicAgentId = "beta"): OpenClawConfig {
    const match = { channel: "telegram", accountId: "account-fixture" };
    return {
      session: { store: path.join(fixtures.tmpDir(), "agents", "{agentId}", "sessions.json") },
      agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } },
      channels: {
        telegram: { direct: { "123": { topics: { "77": { agentId: topicAgentId } } } } },
      },
      bindings: [{ agentId: "alpha", match, session: { dmScope: "per-peer" } }],
    };
  }

  it.each([
    {
      name: "the account's agent",
      ctx: { OriginatingTo: "telegram:123", MessageThreadId: undefined },
      sessionKey: "agent:alpha:direct:123",
    },
    {
      name: "a direct-message topic's agent",
      ctx: { OriginatingTo: "telegram:123", MessageThreadId: 77 },
      sessionKey: "agent:beta:direct:123:thread:123:77",
    },
    {
      name: "a forum topic's agent",
      ctx: { OriginatingTo: "telegram:-100123:topic:77", MessageThreadId: 77 },
      sessionKey: "agent:beta:telegram:group:-100123:topic:77",
    },
  ])(
    "records a first echo once in the session that the turn creates for $name",
    async ({ ctx, sessionKey }) => {
      const cfg = multiAgentConfig();
      const actors = new Set<string>();
      const unsubscribe = onTrustedMessageAuditEvent((event) => actors.add(event.actorId));
      try {
        await echo({ ...ctx, SessionKey: sessionKey }, cfg);
        await echo({ ...ctx, SessionKey: sessionKey }, cfg);
      } finally {
        unsubscribe();
      }

      expect(sendText).toHaveBeenCalledOnce();
      expect([...actors]).toEqual(["gateway"]);
      expect(await startTurn(cfg, sessionKey)).toMatchObject({
        createdActor: creator,
        sandbox: "required",
      });
      expect(await recordedEchoes(cfg)).toEqual([sessionKey]);
    },
  );

  it.each([
    { name: "keeps a binding", before: "bound", after: "bound", recorded: true },
    { name: "keeps an unused binding", before: "other", after: "other", recorded: true },
    { name: "is bound to the same session", before: undefined, after: "same", recorded: true },
    { name: "had no readable binding", before: "unavailable", after: undefined, recorded: false },
    { name: "is unbound", before: "bound", after: undefined, recorded: false },
    { name: "expires during transcription", before: "expires", after: undefined, recorded: false },
    { name: "gains a binding elsewhere", before: undefined, after: "other", recorded: false },
  ])(
    "follows the conversation that $name while the echo is being sent",
    async ({ before, after, recorded }) => {
      const cfg = multiAgentConfig();
      const keys = { bound: "agent:alpha:fork", other: "agent:alpha:elsewhere" };
      const sessionKey =
        before === "bound" || before === "expires" ? keys.bound : "agent:alpha:direct:123";
      const select = (name?: string): string | undefined =>
        name === "same"
          ? sessionKey
          : keys[(name === "expires" ? "bound" : name) as keyof typeof keys];
      let target = select(before);
      registerBindings(() => target);
      sendText.mockImplementationOnce(async () => {
        target = select(after);
        return { channel: "telegram", messageId: "echo-fixture" };
      });
      const ctx = {
        Provider: "telegram",
        AccountId: "account-fixture",
        OriginatingTo: "telegram:123",
        MessageSid: "42",
        SessionKey: sessionKey,
        AgentId: "alpha",
      };
      const route = ingressRoute(sessionKey, before === "unavailable" ? before : target);
      if (before === "expires") {
        runCapabilityMock.mockImplementationOnce(async () => {
          target = undefined;
          const text = "identical synthetic transcript";
          return { outputs: [{ kind: "audio.transcription", attachmentIndex: 0, text }] };
        });
        await transcribeFirstAudio({
          route,
          ctx: { ...ctx, media: [{ path: "/tmp/voice.ogg", contentType: "audio/ogg" }] },
          cfg: { ...cfg, tools: { media: { audio: { echoTranscript: true } } } },
        });
      } else {
        copyConversationBindingRouteFacts(route, ctx);
        await sendTranscriptEcho({ ctx, cfg, transcript: "identical synthetic transcript" });
      }

      expect(sendText).toHaveBeenCalledOnce();
      await startTurn(cfg, sessionKey);
      expect(await recordedEchoes(cfg)).toEqual(recorded ? [sessionKey] : []);
    },
  );

  it("leaves the echo history of a single agent to the chat's own session", async () => {
    const cfg = { ...multiAgentConfig(), agents: { entries: { alpha: {} } } };
    await echo({ OriginatingTo: "telegram:-100123", SessionKey: "agent:alpha:fork" }, cfg);

    expect(await recordedEchoes(cfg)).toEqual(["agent:alpha:telegram:group:-100123"]);
  });

  it("does not record an echo whose topic changes agents while it is being sent", async () => {
    const cfg = multiAgentConfig();
    const ctx = { OriginatingTo: "telegram:123", MessageThreadId: 77 };
    sendText.mockImplementationOnce(async () => {
      setRuntimeConfigSnapshot(multiAgentConfig("alpha"));
      return { channel: "telegram", messageId: "echo-fixture" };
    });
    const sessionKey = "agent:beta:direct:123:thread:123:77";
    await echo({ ...ctx, SessionKey: sessionKey }, cfg);

    expect(sendText).toHaveBeenCalledOnce();
    await startTurn(cfg, sessionKey);
    expect(await recordedEchoes(cfg)).toEqual([]);
  });

  it("preserves separate source messages, accounts, and chats with identical transcripts", async () => {
    await echo();
    await echo({ MessageSid: "43" });
    await echo({ AccountId: "second-account" });
    await echo({ OriginatingTo: "telegram:-100456:topic:7" });
    expect(sendText).toHaveBeenCalledTimes(4);
  });
});
