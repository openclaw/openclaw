import { createServer } from "node:http";
import { expectDefined } from "@openclaw/normalization-core/expect";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  resetPluginRuntimeStateForTest,
  type PluginRecord,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  resolveTelegramThreadSpec,
  telegramPlugin,
  type TelegramBotMessage as Message,
} from "../extensions/telegram/api.js";
import { sendMessageTelegram, setTelegramRuntime } from "../extensions/telegram/runtime-api.js";
import {
  clearTelegramRuntimeForTest,
  createTelegramMessageCache,
  getOrCreateAccountThrottler,
  releaseAccountThrottler,
  resetTelegramMessageCacheForTest,
  resolveTelegramMessageCacheScope,
} from "../extensions/telegram/test-api.js";
import { hasInProcessGatewayToolCaller } from "../src/agents/tools/gateway-caller-availability.js";
import * as messageGateway from "../src/agents/tools/gateway.js";
import * as inProcess from "../src/agents/tools/in-process-gateway.js";
import { createMessageTool } from "../src/agents/tools/message-tool-execution.js";
import * as toolGateway from "../src/agents/tools/message-tool-gateway.js";
import * as sessionsSend from "../src/agents/tools/sessions-send-executor.js";
import { dispatchChannelMessageAction } from "../src/channels/plugins/message-action-dispatch.js";
import * as conversations from "../src/config/sessions/conversation-registry.js";
import {
  commitReplySessionInitialization,
  loadReplySessionInitializationSnapshot,
} from "../src/config/sessions/session-accessor.reset.js";
import * as sessionCheck from "../src/config/sessions/session-entry-current-check.js";
import { resolveAttachGrant, revokeAttachGrant } from "../src/gateway/mcp-grant-store.js";
import * as mcp from "../src/gateway/mcp-http-request.test-support.js";
import { closeMcpLoopbackServer } from "../src/gateway/mcp-http.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../src/gateway/test-helpers.e2e.js";
import { acquireGatewayE2ePortBlock } from "../src/gateway/test-helpers.listener.js";
import * as httpBody from "../src/infra/http-body.js";
import { getPluginInstance } from "../src/plugins/plugin-instance-scope.js";
import { normalizeSessionDeliveryState } from "../src/utils/delivery-context.shared.js";
import { listenLoopback, readBody, replyJson } from "./telegram-http.test-support.js";

const CHAT = -1001;
const TOPIC = 77;
const SESSION = "agent:main:telegram:group:-1001:topic:77";

let testState: OpenClawTestState;
let cfg: OpenClawConfig;
let afterStoreRead: (() => void) | undefined;
let sessionCurrent: boolean;
let pluginRecord: PluginRecord;

function context(
  overrides: Partial<ChannelMessageActionContext> = {},
): ChannelMessageActionContext {
  return {
    channel: "telegram",
    action: "read",
    cfg,
    params: {},
    accountId: "default",
    requesterAccountId: "default",
    requesterSenderId: "1",
    sessionKey: SESSION,
    conversationReadOrigin: "delegated",
    toolContext: {
      currentChannelProvider: "telegram",
      currentChatType: "group",
      currentChannelId: String(CHAT),
      currentThreadTs: String(TOPIC),
      currentMessageId: "150",
    },
    assertDirectAdapterHandoff: () => {
      if (!sessionCurrent) {
        throw new Error("Session authority was revoked");
      }
    },
    ...overrides,
  };
}

function cache() {
  return createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
    ),
  });
}

async function record(
  id: number,
  options: {
    threadId?: number;
    observed?: boolean;
    inbox?: boolean;
    senderId?: number;
    eligible?: boolean;
    body?: string;
    accountId?: string;
    extra?: Partial<Message>;
  } = {},
) {
  const threadId = options.threadId ?? TOPIC;
  const group = options.inbox ? { is_direct_messages: true as const } : { is_forum: threadId > 0 };
  return await cache().record({
    accountId: options.accountId ?? "default",
    chatId: CHAT,
    historyEligible: options.eligible ?? true,
    providerObservedThread:
      options.observed === false
        ? undefined
        : options.inbox
          ? { scope: "direct-messages", id: threadId }
          : resolveTelegramThreadSpec({
              isGroup: true,
              isForum: group.is_forum,
              messageThreadId: threadId || undefined,
            }),
    msg: {
      message_id: id,
      date: 1_700_000_000 + id,
      chat: {
        id: CHAT,
        type: "supergroup",
        title: "Synthetic history",
        ...group,
      },
      ...(options.inbox
        ? { direct_messages_topic: { topic_id: threadId }, message_thread_id: 999 }
        : {}),
      from: {
        id: options.senderId ?? 1,
        is_bot: options.senderId === 999,
        first_name: "Participant",
      },
      text: options.body ?? `Discussion ${id}`,
      ...(!options.inbox && threadId > 0
        ? { message_thread_id: threadId, is_topic_message: true }
        : {}),
      ...options.extra,
    } as Message,
  });
}

async function read(
  params: Record<string, unknown> = {},
  overrides: Partial<ChannelMessageActionContext> = {},
) {
  return await dispatchChannelMessageAction({ ...context(overrides), params });
}

async function expectPage(params: Record<string, unknown>, ids: string[], hasMore: boolean) {
  expect((await read(params))?.details).toMatchObject({
    messages: ids.map((messageId) => ({ messageId })),
    hasMore,
  });
}

beforeEach(async () => {
  resetTelegramMessageCacheForTest();
  resetPluginStateStoreForTests();
  resetPluginRuntimeStateForTest();
  testState = await createOpenClawTestState({
    label: "telegram-history-read",
    layout: "state-only",
  });
  cfg = {
    session: { store: testState.statePath("agents", "main", "sessions", "sessions.json") },
    channels: {
      telegram: {
        botToken: "999:synthetic-test-token",
        groupPolicy: "allowlist",
        groupAllowFrom: ["1"],
        groups: { [CHAT]: { requireMention: true } },
      },
    },
  };
  setRuntimeConfigSnapshot(cfg, cfg);
  sessionCurrent = true;
  afterStoreRead = undefined;
  const owner = createPluginRegistry({
    runtime: createPluginRuntimeMock(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    activateGlobalSideEffects: false,
  });
  pluginRecord = createPluginRecord({ id: "telegram", origin: "bundled" });
  owner.registry.plugins.push(pluginRecord);
  const api = owner.createApi(pluginRecord, { config: cfg, registrationMode: "full" });
  const instance = expectDefined(
    getPluginInstance(pluginRecord),
    "Missing Telegram plugin instance",
  );
  const state = api.runtime.state;
  const openKeyedStore: typeof state.openKeyedStore = <T>(
    options: Parameters<typeof state.openKeyedStore>[0],
  ) => {
    const store = state.openKeyedStore<T>(options);
    const readRange = expectDefined(store.entriesInKeyRange, "Missing indexed history reads");
    return {
      ...store,
      entriesInKeyRange: async (range: Parameters<typeof readRange>[0]) => {
        const entries = await readRange(range);
        const hook = afterStoreRead;
        afterStoreRead = undefined;
        hook?.();
        return entries;
      },
    };
  };
  const runtime = createPluginRuntimeMock({ state: { ...state, openKeyedStore } });
  setTelegramRuntime(runtime);
  instance.run(() => {
    setTelegramRuntime(runtime);
    api.registerChannel({ plugin: { ...telegramPlugin, status: undefined } });
  });
  setActivePluginRegistry(owner.registry);
});

afterEach(async () => {
  afterStoreRead = undefined;
  resetTelegramMessageCacheForTest();
  clearTelegramRuntimeForTest();
  resetPluginRuntimeStateForTest();
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  await testState.cleanup();
});

it.each([
  { name: "group", chat: CHAT, topic: undefined, accountId: "work", singleAccount: false },
  { name: "forum topic", chat: CHAT, topic: TOPIC, accountId: "work", singleAccount: false },
  {
    name: "dashboard-bound forum",
    chat: CHAT,
    topic: TOPIC,
    accountId: undefined,
    singleAccount: true,
    boundKey: "agent:main:dashboard:synthetic",
  },
  {
    name: "channel inbox",
    chat: CHAT,
    topic: TOPIC,
    accountId: undefined,
    singleAccount: true,
    inbox: true,
  },
  {
    name: "single-account default",
    chat: CHAT,
    topic: undefined,
    accountId: undefined,
    singleAccount: true,
  },
  { name: "isolated DM", chat: 1001, topic: undefined, accountId: undefined, singleAccount: true },
])(
  "binds attached MCP reactions and emoji lists to observed $name",
  async ({ chat, topic, accountId, singleAccount, inbox, boundKey }) => {
    const topicKind = inbox ? "direct-topic" : "topic";
    const peer = `${chat}${topic ? `:${topicKind}:${topic}` : ""}`;
    const sessionKey = boundKey ?? `agent:main:telegram:${chat < 0 ? "group" : "direct"}:${peer}`;
    const chatType = chat < 0 ? "group" : "direct";
    const calls: unknown[] = [];
    const workToken = "987:synthetic-work";
    const expectedBot = singleAccount ? cfg.channels?.telegram?.botToken : workToken;
    let outboundMessageId = 154;
    let rejectReaction = false;
    const api = await listenLoopback(
      createServer((req, res) => {
        readBody(req, (body) => {
          const method = req.url?.split("/").at(-1);
          calls.push({
            method,
            ...JSON.parse(body || "{}"),
            selectedBot: req.url === `/bot${expectedBot}/${method}`,
          });
          if (method === "sendMessage") {
            const id = ++outboundMessageId;
            return replyJson(res, {
              ok: true,
              result: {
                message_id: id,
                date: 1_700_000_000 + id,
                text: "Outbound DM",
                ...(id === 155
                  ? { chat: { id: chat, type: "private", first_name: "Participant" } }
                  : {}),
              },
            });
          }
          if (rejectReaction && method === "setMessageReaction") {
            return replyJson(
              res,
              { ok: false, error_code: 400, description: "Bad Request: REACTION_INVALID" },
              400,
            );
          }
          replyJson(res, {
            ok: true,
            result:
              method === "getChat"
                ? { id: chat, available_reactions: [{ type: "emoji", emoji: "👍" }] }
                : true,
          });
        });
      }),
    );
    onTestFinished(() => api.close());
    const portClaim = await acquireGatewayE2ePortBlock();
    const token = "synthetic-attach-gateway";
    cfg.gateway = { mode: "local", port: portClaim.port, auth: { mode: "token", token } };
    cfg.agents = { defaults: { workspace: testState.workspaceDir, skipBootstrap: true } };
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("OPENCLAW_TEST_MINIMAL_GATEWAY", "1");
    vi.stubEnv("OPENCLAW_SKIP_CHANNELS", undefined);
    vi.stubEnv("OPENCLAW_SKIP_PROVIDERS", undefined);
    vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", token);
    cfg.tools = { allow: ["message", "sessions_send"], toolSearch: false };
    cfg.plugins = { allow: ["telegram"], slots: { memory: "none" } };
    cfg.channels!.telegram = {
      ...cfg.channels!.telegram,
      apiRoot: api.url,
      reactionLevel: "minimal",
      enabled: true,
      ...(singleAccount
        ? {}
        : {
            defaultAccount: "default",
            accounts: { default: {}, work: { botToken: workToken } },
          }),
    };
    const gateway = await startGatewayWithClient({
      cfg,
      portClaim,
      token,
      configPath: testState.configPath,
      scopes: ["operator.admin"],
    });
    onTestFinished(() => gateway.server.close());
    onTestFinished(() => disconnectGatewayClient(gateway.client));
    onTestFinished(() => closeMcpLoopbackServer());
    await gateway.server.startupSettled;
    const target = `telegram:${peer}`;
    const delivery = (
      account = accountId,
      from = chatType === "group" ? "telegram:group:" + peer : target,
    ) => {
      const route = { to: target, accountId: account, threadId: topic };
      return normalizeSessionDeliveryState({
        context: { channel: "telegram", ...route },
        origin: {
          provider: "telegram",
          surface: "telegram",
          chatType,
          from,
          ...route,
        },
      });
    };
    const scope = {
      storePath: resolveStorePath(cfg.session?.store, { agentId: "main" }),
      agentId: "main",
      sessionKey,
    };
    await upsertSessionEntry({
      ...scope,
      entry: {
        sessionId: "attached-topic",
        updatedAt: Date.now(),
        chatType,
        delivery: delivery(),
      },
    });
    if (chat === CHAT) {
      await record(150, { accountId, threadId: topic ?? 0, inbox });
      await record(151, { accountId, threadId: 78, inbox });
      await record(153, { accountId, threadId: TOPIC, observed: false });
    } else {
      await cache().record({
        accountId: "default",
        chatId: chat,
        providerObservedThread: { scope: "dm" },
        msg: {
          message_id: 150,
          date: 1_700_000_150,
          chat: { id: chat, type: "private", first_name: "Participant" },
          text: "Synthetic DM",
        },
      });
    }
    const attach = (key: string) =>
      gateway.client.request<{ token: string }>("attach.grant", { sessionKey: key });
    const grant = await attach(sessionKey);
    expect(resolveAttachGrant(grant.token)?.agentId).toBeUndefined();
    const invoke = async (
      action: "react" | "emoji-list",
      extra: Record<string, unknown> = {},
      auth = grant,
    ) =>
      mcp.json(
        await mcp.request(
          mcp.runtime(),
          mcp.toolCall("message", {
            channel: "telegram",
            action,
            ...(action === "react"
              ? { target, messageId: "150", emoji: "👍" }
              : { chatId: target }),
            ...extra,
          }),
          {
            token: auth.token,
            sessionKey: auth === grant ? "agent:main:telegram:group:-1002" : sessionKey,
          },
        ),
      );
    const denied = {
      result: {
        content: [
          {
            text: expect.stringMatching(
              /Reaction failed|exact current chat and account|account.*mismatch|Unknown account|does not match|blocked|denied/i,
            ),
          },
        ],
      },
    };
    expect(await invoke("emoji-list")).toMatchObject(denied);
    expect(await invoke("react", { accountId: accountId ?? "default" })).toMatchObject(denied);
    const observe = async (
      peerId: string,
      account = accountId,
      sessionId?: string,
      from?: string,
    ) => {
      const snapshot = await loadReplySessionInitializationSnapshot(scope);
      expect(
        await commitReplySessionInitialization({
          ...scope,
          activeSessionKey: sessionKey,
          expectedRevision: snapshot.revision,
          snapshotEntry: snapshot.currentEntry,
          sessionEntry: {
            ...expectDefined(snapshot.currentEntry, "topic session"),
            ...(sessionId ? { sessionId } : {}),
            delivery: delivery(account, from),
          },
          routeContext: { peerId, ...(topic ? { parentPeerId: String(chat) } : {}) },
        }),
      ).toMatchObject({ ok: true });
    };
    await observe(`-1002${topic ? `:topic:${topic}` : ""}`);
    expect(await invoke("emoji-list")).toMatchObject(denied);
    await observe(peer);
    if (accountId) {
      const primary = conversations.resolveCurrentSessionPrimaryConversation;
      const lookup = vi.spyOn(conversations, "resolveCurrentSessionPrimaryConversation");
      onTestFinished(() => lookup.mockRestore());
      lookup.mockImplementationOnce(async (input) => ({
        ...expectDefined(await primary(input), "observed conversation"),
        threadId: topic ? undefined : String(TOPIC),
      }));
      expect.soft(await invoke("emoji-list")).toMatchObject(denied);
      lookup.mockImplementationOnce(async (input) => ({
        ...expectDefined(await primary(input), "observed conversation"),
        accountId: "WORK",
        target: "tg:" + peer,
        routeContext: { peerId: "group:" + String(chat) + (topic ? ":77" : "") },
      }));
      expect.soft(await invoke("emoji-list")).toMatchObject({
        result: { isError: false, content: [{ text: expect.stringContaining("👍") }] },
      });
      expect.soft(calls.splice(0)).toMatchObject([{ method: "getChat", chat_id: String(chat) }]);
      if (topic) {
        lookup.mockClear();
        await invoke("react", { channel: "webchat" });
        expect(lookup).not.toHaveBeenCalled();
        const send = vi.spyOn(toolGateway, "createMessageToolGateway");
        const execute = sessionsSend.executeSessionsSend;
        const callers: boolean[] = [];
        const sessionSend = vi
          .spyOn(sessionsSend, "executeSessionsSend")
          .mockImplementation((...args) => {
            callers.push(hasInProcessGatewayToolCaller());
            return execute(...args);
          });
        onTestFinished(() => {
          send.mockRestore();
          sessionSend.mockRestore();
        });
        const batch = [
          mcp.toolCall("message", {
            action: "send",
            channel: "telegram",
            target,
            message: "synthetic",
            dryRun: true,
          }),
          mcp.toolCall(
            "sessions_send",
            { mode: "resume", sessionKey: "agent:main:subagent:synthetic", message: "synthetic" },
            2,
          ),
          mcp.toolCall("message", { action: "emoji-list", chatId: target }, 3),
        ];
        const results = await mcp.json(await mcp.request(mcp.runtime(), batch, grant));
        expect.soft(send).toHaveBeenCalledTimes(2);
        expect
          .soft(send.mock.results[0]?.value)
          .toMatchObject({ resolveAgentRuntimeIdentityToken: expect.any(Function) });
        expect.soft(results).toMatchObject([
          { id: 1, result: { isError: false } },
          {
            id: 2,
            result: {
              content: [
                { text: expect.stringContaining("requires an admitted parent tool caller") },
              ],
            },
          },
          { id: 3, result: { isError: false, content: [{ text: expect.stringContaining("👍") }] } },
        ]);
        expect.soft(calls.splice(0)).toMatchObject([{ method: "getChat", chat_id: String(chat) }]);
        expect.soft(callers).toEqual([false]);
        const capture = vi.spyOn(sessionCheck, "captureSessionEntryCurrentCheckAsyncInternal");
        try {
          for (const failure of [capture, lookup]) {
            failure.mockRejectedValueOnce(new Error("Session publication pending"));
            const mixed = await mcp.request(
              mcp.runtime(),
              [
                ...batch,
                mcp.toolCall(
                  "message",
                  { action: "react", channel: "telegram", target, messageId: "150", emoji: "👍" },
                  4,
                ),
              ],
              grant,
            );
            expect.soft(mixed.status).toBe(200);
            expect.soft(await mcp.json(mixed)).toMatchObject([
              { id: 1, result: { isError: false } },
              {
                id: 2,
                result: {
                  content: [
                    { text: expect.stringContaining("requires an admitted parent tool caller") },
                  ],
                },
              },
              { id: 3, error: { code: -32000 } },
              { id: 4, error: { code: -32000 } },
            ]);
            expect.soft(calls).toEqual([]);
          }
          expect.soft(callers).toEqual([false, false, false]);
        } finally {
          capture.mockRestore();
        }
        await releaseAccountThrottler(workToken);
        const resume = Promise.withResolvers<void>();
        const settled = Promise.withResolvers<void>();
        let queued = false;
        getOrCreateAccountThrottler(workToken, () => async (prev, method, payload, signal) => {
          if (method !== "setMessageReaction") {
            return prev(method, payload, signal);
          }
          queued = true;
          await resume.promise;
          try {
            return await prev(method, payload, signal);
          } finally {
            settled.resolve();
          }
        });
        try {
          sessionSend.mockImplementationOnce(async (...args) => {
            resume.resolve();
            if (queued) {
              await settled.promise;
            }
            return execute(...args);
          });
          const timed = await mcp.json(
            await mcp.request(
              mcp.runtime(),
              [
                mcp.toolCall("message", {
                  action: "react",
                  channel: "telegram",
                  target,
                  messageId: "150",
                  emoji: "👍",
                  timeoutMs: 1000,
                }),
                batch[1],
              ],
              grant,
            ),
          );
          expect(queued).toBe(true);
          expect.soft(timed).toMatchObject([
            {
              id: 1,
              result: { isError: true, content: [{ text: expect.stringMatching(/timeout/i) }] },
            },
            { id: 2 },
          ]);
          expect.soft(calls.splice(0)).toEqual([]);
        } finally {
          resume.resolve();
          await releaseAccountThrottler(workToken);
        }
        sessionSend.mockImplementationOnce(async (...args) => {
          const result = await execute(...args);
          await observe(peer, "default");
          return result;
        });
        const stale = await mcp.json(
          await mcp.request(
            mcp.runtime(),
            [
              batch[1],
              mcp.toolCall(
                "message",
                { action: "emoji-list", accountId: "work", chatId: target },
                4,
              ),
            ],
            grant,
          ),
        );
        expect.soft(stale).toMatchObject([{ id: 2 }, { id: 4, result: { isError: true } }]);
        expect.soft(calls.splice(0)).toEqual([]);
        await observe(peer);
        send.mockRestore();
        sessionSend.mockRestore();
        const bind = inProcess.bindAgentToolGatewayRequest;
        const dispatch = vi
          .spyOn(inProcess, "bindAgentToolGatewayRequest")
          .mockImplementationOnce((options) => {
            const request = bind(options);
            return <T>(input: Parameters<typeof request>[0]) => {
              if (
                input.method === "message.action" &&
                input.params &&
                typeof input.params === "object"
              ) {
                const params = { ...input.params };
                Reflect.deleteProperty(params, "channel");
                Reflect.deleteProperty(params, "agentId");
                return request<T>({ ...input, params });
              }
              return request<T>(input);
            };
          });
        onTestFinished(() => dispatch.mockRestore());
        expect.soft(await invoke("emoji-list")).toMatchObject({
          result: { isError: false, content: [{ text: expect.stringContaining("👍") }] },
        });
        expect.soft(dispatch).toHaveBeenCalled();
        expect.soft(calls.splice(0)).toMatchObject([{ method: "getChat", chat_id: String(chat) }]);
        dispatch.mockRestore();
        const bodyGrant = await attach(sessionKey);
        const readBodyWithLimit = httpBody.readRequestBodyWithLimit;
        const body = vi
          .spyOn(httpBody, "readRequestBodyWithLimit")
          .mockImplementationOnce(async (...args) => {
            const result = await readBodyWithLimit(...args);
            revokeAttachGrant(bodyGrant.token);
            return result;
          });
        onTestFinished(() => body.mockRestore());
        const request = mcp.toolCall("message", {
          action: "emoji-list",
          channel: "telegram",
          chatId: target,
        });
        lookup.mockClear();
        expect.soft((await mcp.request(mcp.runtime(), request, bodyGrant)).status).toBe(401);
        expect.soft(lookup).not.toHaveBeenCalled();
        body.mockRestore();
        const lookupGrant = await attach(sessionKey);
        lookup.mockImplementationOnce(async (input) => {
          const result = await primary(input);
          revokeAttachGrant(lookupGrant.token);
          return result;
        });
        expect.soft((await mcp.request(mcp.runtime(), request, lookupGrant)).status).toBe(401);
        expect.soft(Boolean(resolveAttachGrant(lookupGrant.token))).toBe(false);
        for (const replacement of ["peer", "session"]) {
          lookup.mockImplementationOnce(async (input) => {
            const result = await primary(input);
            if (replacement === "peer") {
              await observe("-1002:topic:77");
            } else {
              await observe(peer, accountId, "replacement-topic");
            }
            return result;
          });
          expect.soft(await invoke("emoji-list"), replacement).toMatchObject({
            result: { isError: true, content: [{ text: "MCP tool grant is no longer current" }] },
          });
          expect.soft(calls.splice(0), replacement).toEqual([]);
          await observe(peer);
        }
      }
      lookup.mockRestore();
    }
    const noChat = await attach("agent:main:main");
    for (const action of ["react", "emoji-list"] as const) {
      expect(await invoke(action, {}, { token: mcp.runtime().ownerToken })).toMatchObject(denied);
    }
    for (const action of ["react", "emoji-list"] as const) {
      expect(await invoke(action, { accountId: "work" }, noChat)).toMatchObject(denied);
      for (const other of [
        "telegram:-1002",
        ...(topic ? [`telegram:-1001:${topicKind}:78`] : []),
      ]) {
        expect(
          await invoke(action, action === "react" ? { target: other } : { chatId: other }),
        ).toMatchObject(denied);
      }
      expect(
        await invoke(action, { accountId: accountId === "work" ? "default" : "work" }),
      ).toMatchObject(denied);
    }
    await gateway.client.request("attach.revoke", { token: noChat.token });
    if (chat === CHAT) {
      expect.soft(await invoke("react", { messageId: "151" })).toMatchObject(denied);
      expect.soft(await invoke("react", { messageId: "153" })).toMatchObject(denied);
    }
    if (topic) {
      for (const action of ["react", "emoji-list"] as const) {
        const key = action === "react" ? "target" : "chatId";
        for (const selector of [
          { threadId: "78" },
          { thread_id: "78" },
          { messageThreadId: "78" },
          { threadId: "77", thread_id: "78" },
          { thread_id: "77", threadId: "78" },
          { messageThreadId: "77", message_thread_id: "78" },
          { chatId: String(chat), chat_id: "-1002" },
          { channelId: String(chat), channel_id: "-1002" },
          { accountId: accountId ?? "default", account_id: "other" },
          ...(action === "react" ? [{ to: "-1002" }, { channelId: "-1002" }] : []),
        ]) {
          expect
            .soft(await invoke(action, { [key]: String(chat), ...selector }))
            .toMatchObject(denied);
        }
        expect
          .soft(
            await invoke(action, {
              [key]: inbox ? "telegram:-1001:topic:77" : "telegram:-1001:direct-topic:77",
            }),
          )
          .toMatchObject(denied);
      }
    }
    expect.soft(await invoke("react", { messageId: "152" })).toMatchObject(denied);
    expect(calls).toEqual([]);
    if (chatType === "direct") {
      if (typeof expectedBot !== "string") {
        throw new Error("Expected a synthetic DM bot token");
      }
      const bot = expectedBot;
      const readPrimary = () =>
        conversations.resolveCurrentSessionPrimaryConversation({
          ...scope,
          sessionId: "attached-topic",
        });
      const original = expectDefined(await readPrimary(), "observed DM");
      for (const action of ["emoji-list", "react"] as const) {
        await releaseAccountThrottler(bot);
        let changed = false;
        getOrCreateAccountThrottler(bot, () => async (prev, method, payload, signal) => {
          if (method === (action === "react" ? "setMessageReaction" : "getChat")) {
            await observe(peer, accountId, undefined, "telegram:1002");
            changed = true;
          }
          return prev(method, payload, signal);
        });
        try {
          const held = await invoke(action);
          expect(changed).toBe(true);
          expect((await loadReplySessionInitializationSnapshot(scope)).currentEntry).toMatchObject({
            sessionId: "attached-topic",
            delivery: { origin: { from: "telegram:1002" } },
          });
          expect(await readPrimary()).toMatchObject({
            conversationRef: original.conversationRef,
            sessionKey,
          });
          expect.soft(calls.splice(0), action).toEqual([]);
          expect.soft(held).toMatchObject({ result: { isError: true } });
          expect(await invoke(action)).toMatchObject(denied);
          expect(calls).toEqual([]);
        } finally {
          await releaseAccountThrottler(bot);
          await observe(peer);
        }
      }
      for (const id of [155, 156]) {
        expect(await sendMessageTelegram(String(chat), "Outbound DM", { cfg })).toMatchObject({
          messageId: String(id),
        });
      }
      expect(calls.splice(0)).toMatchObject([{ method: "sendMessage" }, { method: "sendMessage" }]);
      resetTelegramMessageCacheForTest();
      expect.soft(await invoke("react", { messageId: "156" })).toMatchObject(denied);
      expect
        .soft(await invoke("react", { messageId: "155" }))
        .toMatchObject({ result: { content: [{ text: expect.stringMatching(/"ok": *true/) }] } });
      expect
        .soft(calls.splice(0))
        .toMatchObject([{ method: "setMessageReaction", message_id: 155, selectedBot: true }]);
    }
    resetTelegramMessageCacheForTest();
    const reactionKey = { idempotencyKey: "synthetic-reaction", threadId: topic?.toString() };
    const listKey = { idempotencyKey: "synthetic-emoji-list", threadId: topic?.toString() };
    const react = await invoke("react", reactionKey);
    const list = await invoke("emoji-list", listKey);
    expect.soft(react).toMatchObject({
      result: { isError: false, content: [{ text: expect.stringMatching(/"ok": *true/) }] },
    });
    expect.soft(list).toMatchObject({
      result: { isError: false, content: [{ text: expect.stringContaining("👍") }] },
    });
    expect.soft(calls).toMatchObject([
      { method: "setMessageReaction", chat_id: String(chat), message_id: 150, selectedBot: true },
      { method: "getChat", chat_id: String(chat), selectedBot: true },
    ]);
    if (topic) {
      expect
        .soft(await invoke("emoji-list", { ...listKey, chatId: "telegram:-1001:topic:78" }))
        .toMatchObject(denied);
      expect
        .soft(await invoke("react", { ...reactionKey, messageId: "152" }))
        .toMatchObject(denied);
      expect(calls).toHaveLength(2);
      expect(
        await invoke("emoji-list", {
          chat_id: "tg:" + peer,
          threadId: String(topic),
          thread_id: String(topic),
          accountId: accountId ?? "default",
          account_id: (accountId ?? "default").toUpperCase(),
        }),
      ).toMatchObject({
        result: { isError: false, content: [{ text: expect.stringContaining("👍") }] },
      });
      expect(calls.at(-1)).toMatchObject({
        method: "getChat",
        chat_id: String(chat),
        selectedBot: true,
      });
    }
    for (const action of ["react", "emoji-list"] as const) {
      expect
        .soft(await invoke(action, action === "react" ? { target: peer } : { chatId: peer }))
        .toMatchObject({
          result: {
            isError: false,
            content: [
              {
                text:
                  action === "react"
                    ? expect.stringMatching(/"ok": *true/)
                    : expect.stringContaining("👍"),
              },
            ],
          },
        });
      expect
        .soft(await invoke(action, { channel: undefined, target: undefined, chatId: undefined }))
        .toMatchObject({
          result: {
            isError: false,
            content: [
              {
                text:
                  action === "react"
                    ? expect.stringMatching(/"ok": *true/)
                    : expect.stringContaining("👍"),
              },
            ],
          },
        });
    }
    const callCount = calls.length;
    const resolveIdentity = messageGateway.resolveMessageActionAgentRuntimeIdentity;
    const dispatch = vi
      .spyOn(messageGateway, "resolveMessageActionAgentRuntimeIdentity")
      .mockImplementationOnce(async (...args) => {
        await gateway.client.request("attach.revoke", { token: grant.token });
        return resolveIdentity(...args);
      });
    onTestFinished(() => dispatch.mockRestore());
    expect.soft(await invoke("react")).toMatchObject({ result: { isError: true } });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(callCount);
    dispatch.mockRestore();
    await gateway.client.request("attach.revoke", { token: grant.token });
    expect(
      (await mcp.request(mcp.runtime(), mcp.toolCall("message"), { token: grant.token })).status,
    ).toBe(401);
    if (chatType === "direct") {
      const shared = { ...scope, sessionKey: "agent:main:main" };
      const recordShared = async (direct: boolean) => {
        const state = await loadReplySessionInitializationSnapshot(shared);
        expect(
          await commitReplySessionInitialization({
            ...shared,
            activeSessionKey: shared.sessionKey,
            expectedRevision: state.revision,
            snapshotEntry: state.currentEntry,
            sessionEntry: {
              sessionId: "shared-dm",
              updatedAt: Date.now(),
              ...(direct ? { chatType } : {}),
              delivery: delivery(),
            },
            routeContext: { peerId: peer },
          }),
        ).toMatchObject({ ok: true });
      };
      await recordShared(false);
      const primary = () =>
        conversations.resolveCurrentSessionPrimaryConversation({
          ...shared,
          sessionId: "shared-dm",
        });
      expect(await primary()).toMatchObject({ role: "primary", routeContextObserved: true });
      const pending = await attach(shared.sessionKey);
      if (typeof expectedBot !== "string") {
        throw new Error("missing synthetic token");
      }
      await releaseAccountThrottler(expectedBot);
      let demoted = false;
      getOrCreateAccountThrottler(expectedBot, () => async (prev, method, payload, signal) => {
        if (method === "getChat") {
          await recordShared(true);
          demoted = true;
        }
        return prev(method, payload, signal);
      });
      try {
        const result = await invoke("emoji-list", {}, pending);
        expect(demoted).toBe(true);
        expect(await primary()).toBeUndefined();
        expect.soft(calls.slice(callCount)).toEqual([]);
        expect.soft(result).toMatchObject({ result: { isError: true } });
      } finally {
        await releaseAccountThrottler(expectedBot);
        await gateway.client.request("attach.revoke", { token: pending.token });
      }
      const participant = await attach(shared.sessionKey);
      for (const action of ["react", "emoji-list"] as const) {
        expect(await invoke(action, {}, participant)).toMatchObject(denied);
      }
      expect(calls).toHaveLength(callCount);
      await gateway.client.request("attach.revoke", { token: participant.token });
    }
    if (topic && accountId) {
      for (const action of ["emoji-list", "react"] as const) {
        await releaseAccountThrottler(workToken);
        const queued = await attach(sessionKey);
        getOrCreateAccountThrottler(workToken, () => async (prev, method, payload, signal) => {
          if (method === "getChat") {
            await gateway.client.request("attach.revoke", { token: queued.token });
          }
          return prev(method, payload, signal);
        });
        try {
          rejectReaction = action === "react";
          const before = calls.length;
          const result = await invoke(action, {}, queued);
          expect(Boolean(resolveAttachGrant(queued.token))).toBe(false);
          expect
            .soft(calls.slice(before))
            .toMatchObject(rejectReaction ? [{ method: "setMessageReaction" }] : []);
          if (!rejectReaction) {
            expect.soft(result).toMatchObject({ result: { isError: true } });
          }
        } finally {
          await releaseAccountThrottler(workToken);
        }
      }
    }
  },
  120_000,
);

describe("Telegram retained history through shared message dispatch", () => {
  it("discovers the shared read schema and pages native IDs with safe attributed results", async () => {
    const tool = createMessageTool({
      config: cfg,
      agentAccountId: "default",
      currentChannelProvider: "telegram",
    });
    for (const params of [{ before: "100", limit: 3 }, { messageId: "9" }]) {
      expect(Value.Check(tool.parameters, { action: "read", channel: "telegram", ...params })).toBe(
        true,
      );
    }
    for (const id of [9, 10, 99, 100, 150, 151]) {
      await record(id);
    }
    await record(98, { senderId: 2, body: "Not permitted by the current sender allowlist" });
    await record(8, { eligible: false, body: "Unauthenticated legacy context" });
    await record(97, { threadId: 78, body: "Sibling topic" });
    await record(96, { accountId: "other", body: "Sibling account" });

    expect((await read({ limit: 3 }))?.details).toMatchObject({
      messages: [{ messageId: "10" }, { messageId: "99" }, { messageId: "100" }],
      hasMore: true,
      oldestMessageId: "10",
    });
    expect((await read({ before: "10", limit: 3 }))?.details).toMatchObject({
      messages: [
        { messageId: "9", senderId: "1", timestamp: 1_700_000_009_000, body: "Discussion 9" },
      ],
      hasMore: false,
    });
    await expectPage({ after: "99", limit: 3 }, ["100", "150", "151"], false);
    await expectPage({ before: "101", after: "8", limit: 2 }, ["99", "100"], true);
    await expectPage({ before: "99", after: "8", limit: 2 }, ["9", "10"], false);
    await record(9, {
      body: "An attached chart",
      extra: {
        photo: [{ file_id: "chart-id", file_unique_id: "chart-unique", width: 10, height: 10 }],
      },
    });
    await cache().recordResolvedMedia({
      accountId: "default",
      chatId: CHAT,
      messageId: "9",
      media: {
        id: "cached-chart",
        fileUniqueId: "chart-unique",
        size: 20,
        savedAt: 1_700_000_100_000,
        kind: "image",
        path: "/private/__private_chart.png",
        fileName: "__private_chart.png",
      },
    });
    const exact = await read({ messageId: "9" });
    expect(exact?.details).toMatchObject({
      messages: [{ messageId: "9", body: "An attached chart", mediaRef: "telegram:file/chart-id" }],
      hasMore: false,
    });
    expect(JSON.stringify(exact)).not.toContain("__private_chart");
    expect(exact?.details).not.toHaveProperty("messages.0.sourceMessage");
    expect(exact?.details).not.toHaveProperty("messages.0.resolvedMedia");
  });

  it("keeps topicless reads strict and cannot borrow scope from model arguments", async () => {
    await record(101, { threadId: 0, body: "Group root" });
    await record(102, { body: "Private to this topic" });
    const directTopic = await record(103, { body: "Channel direct-message topic" });
    await cache().record({
      accountId: "default",
      chatId: CHAT,
      msg: directTopic.sourceMessage,
      historyEligible: true,
      providerObservedThread: { scope: "direct-messages", id: TOPIC },
    });
    expect((await read({ messageId: "103" }))?.details).toMatchObject({ messages: [] });
    const root = { ...context().toolContext, currentThreadTs: undefined };
    expect((await read({}, { toolContext: root }))?.details).toMatchObject({
      messages: [{ messageId: "101" }],
    });
    expect((await read({ messageId: "102" }, { toolContext: root }))?.details).toMatchObject({
      messages: [],
    });
    await expect(read({ threadId: TOPIC }, { toolContext: root })).rejects.toThrow(/exact topic/);
    for (const overrides of [
      { accountId: "other" },
      { requesterAccountId: undefined },
      { requesterSenderId: undefined },
      { sessionKey: undefined },
      { toolContext: { ...context().toolContext, currentChannelProvider: "discord" } },
      { toolContext: { ...context().toolContext, currentThreadTs: "78" } },
    ]) {
      const params = {
        messageId: "102",
        to: `${CHAT}:topic:${TOPIC}`,
        sessionKey: SESSION,
        requesterAccountId: "default",
        requesterSenderId: "1",
        toolContext: context().toolContext,
        conversationReadOrigin: "direct-operator",
      };
      await expect(read(params, overrides)).rejects.toThrow();
    }
    await expect(read({ to: "-1002" })).rejects.toThrow(/exact topic/);
    await expect(read({ to: `${CHAT}:direct-topic:${TOPIC}` })).rejects.toThrow(/exact topic/);
    await expect(read({}, { requesterSenderId: "2" })).rejects.toThrow(/current group policy/);
  });

  it.each(["policy", "session", "plugin"] as const)(
    "rechecks %s authority after retained storage awaits",
    async (owner) => {
      await record(10);
      afterStoreRead = () => {
        if (owner === "policy") {
          const denied = structuredClone(cfg);
          denied.channels!.telegram!.groups![CHAT] = { enabled: false };
          setRuntimeConfigSnapshot(denied, denied);
        } else if (owner === "session") {
          sessionCurrent = false;
        } else {
          pluginRecord.enabled = false;
        }
      };
      await expect(read({ conversationReadOrigin: "direct-operator" })).rejects.toThrow(
        /policy changed|authenticated current|authority|revoked|reloaded/i,
      );
    },
  );

  it("reads older discussion after a session reset watermark and durable cache reopen", async () => {
    await record(9, { body: "The launch codeword is cobalt" });
    await record(100, {
      body: "/status",
      extra: { entities: [{ type: "bot_command", offset: 0, length: 7 }] },
    });
    cfg.commands = { allowFrom: { telegram: ["999"] } };
    const key = resolveAmbientTranscriptWatermarkKey({
      channel: "telegram",
      accountId: "default",
      conversationId: String(CHAT),
      threadId: TOPIC,
    });
    await upsertSessionEntry({
      storePath: resolveStorePath(cfg.session?.store, { agentId: "main" }),
      agentId: "main",
      sessionKey: SESSION,
      entry: {
        sessionId: "after-reset",
        updatedAt: 1_800_000_000_000,
        ambientTranscriptWatermarks: {
          [key]: {
            sessionId: "after-reset",
            messageId: "140",
            timestampMs: 1_800_000_000_000,
            updatedAt: 1_800_000_000_000,
          },
        },
      },
    });
    resetTelegramMessageCacheForTest();
    resetPluginStateStoreForTests();
    expect((await read({ before: "140" }))?.details).toMatchObject({
      messages: [{ messageId: "9", body: "The launch codeword is cobalt" }],
      hasMore: false,
    });
    expect((await read({ messageId: "9" }))?.details).toMatchObject({
      messages: [{ messageId: "9", body: "The launch codeword is cobalt" }],
    });
  });
});
