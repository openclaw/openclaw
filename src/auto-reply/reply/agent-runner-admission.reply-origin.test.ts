import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { ChannelThreadingContext } from "../../channels/plugins/types.core.js";
import * as conversationRegistry from "../../config/sessions/conversation-registry.js";
import {
  loadExactSessionEntry,
  updateSessionLastRoute,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitScheduledOccurrence } from "../../cron/execution-context-admission.js";
import { makeCronReceiptJob } from "../../cron/store/run-receipt-store.test-support.js";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  closeOpenClawAgentDatabasesAsync,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { prepareReplyTurnExecution, readRunReplyOrigin } from "./agent-runner-admission.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import { finalizeInboundContext } from "./inbound-context.js";
import { initSessionState } from "./session.js";

function createScheduledTurnParams(params: {
  sessionEntry?: SessionEntry;
  sessionId: string;
  storePath: string;
  job: ReturnType<typeof makeCronReceiptJob> & {
    payload: { kind: "agentTurn"; message: string; toolsAllow: string[] };
    delivery: { mode: "announce"; channel: "telegram"; to: string };
    scheduledToolPolicy: { version: 1; mode: "trusted" };
  };
  occurrence: Awaited<ReturnType<typeof admitScheduledOccurrence>>;
  cfg: OpenClawConfig;
}): AgentTurnParams {
  const base = createTestFollowupRun({
    config: params.cfg,
    agentId: "main",
    agentAccountId: "work",
    sessionId: params.sessionId,
    sessionKey: "agent:main:main",
    scheduledAutomation: {
      job: params.job,
      occurrence: params.occurrence,
      admissionSource: "operator-schedule",
      deliveryAttemptFence: {
        prepare: async () => {},
        beforeAttempt: async () => {},
        assertCurrent: () => {},
      },
      assertCurrent: () => {},
    },
    scheduledToolPolicy: params.job.scheduledToolPolicy,
  });
  return {
    commandBody: "check",
    followupRun: base,
    sessionCtx: {
      OriginatingChannel: "telegram",
      OriginatingTo: params.job.delivery.to,
      AccountId: "work",
    },
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    sessionKey: "agent:main:main",
    storePath: params.storePath,
    resolvedVerboseLevel: "off",
    typingSignals: {} as AgentTurnParams["typingSignals"],
    blockReplyPipeline: null,
    applyReplyToMode: (payload) => payload,
    shouldEmitToolResult: () => false,
    shouldEmitToolOutput: () => false,
    pendingToolTasks: new Set(),
    getActiveSessionEntry: () => params.sessionEntry,
  };
}

it("records the chat conversation a run's reply goes to", () => {
  expect(
    readRunReplyOrigin({
      OriginatingChannel: "slack",
      AccountId: "work",
      OriginatingTo: "user:U1",
    }),
  ).toEqual({ replyOrigin: { channel: "slack", accountId: "work", to: "user:U1" } });
});

it("records none for a Control UI turn", () => {
  expect(readRunReplyOrigin({ OriginatingChannel: "webchat", Surface: "webchat" })).toEqual({});
  expect(readRunReplyOrigin({ Surface: "webchat" })).toEqual({});
});

const SESSION_KEY = "agent:main:main";
const tempDirs = createTempDirTracker();

afterEach(async () => {
  vi.restoreAllMocks();
  setActivePluginRegistry(createTestRegistry([]));
  await closeOpenClawAgentDatabasesAsync();
  tempDirs.cleanup();
});

function createChatHistory(storePath: string) {
  const cfg = { session: { store: storePath } };
  const delivery = (to: string, accountId = "work") => ({ channel: "telegram", to, accountId });
  return {
    upgrade: async () =>
      runOpenClawAgentWriteTransaction(
        ({ db }) =>
          db.exec(
            "UPDATE session_conversations SET route_context_json = json_remove(route_context_json, '$.context.targetObserved')",
          ),
        toDatabaseOptions(
          resolveSqliteReadScope({ agentId: "main", sessionKey: SESSION_KEY, storePath }),
        ),
      ),
    inbound: (
      peer: string,
      options: {
        body?: string;
        chatType?: "group";
        nativeChannelId?: string;
        pinnedToOwner?: boolean;
        routePeer?: string;
        threadId?: string;
      } = {},
    ) =>
      initSessionState({
        cfg,
        commandAuthorized: true,
        ctx: finalizeInboundContext({
          Body: options.body ?? "hello",
          SessionKey: SESSION_KEY,
          ChatType: options.chatType ?? "direct",
          Provider: "telegram",
          OriginatingChannel: "telegram",
          OriginatingTo: `telegram:${peer}`,
          From: `telegram:${peer}`,
          To: `telegram:${peer}`,
          NativeChannelId: options.nativeChannelId,
          AccountId: "work",
          TransportThreadId: options.threadId,
          ConversationRoutePeerId: options.routePeer ?? peer,
          ConversationRouteContextObserved: true,
          InboundAccessAuthorized: true,
          CommandAuthorized: true,
        }),
        ...(options.pinnedToOwner ? { pinnedMainDmRouteSessionKey: SESSION_KEY } : {}),
      }),
    report: (to: string, chatType: "direct" | "group" = "direct", accountId = "work") =>
      updateSessionLastRoute({
        storePath,
        sessionKey: SESSION_KEY,
        ...delivery(to, accountId),
        ctx: {
          Provider: "telegram",
          OriginatingChannel: "telegram",
          OriginatingTo: to,
          From: to,
          To: to,
          AccountId: accountId,
          ChatType: chatType,
        },
      }),
    olderReport: (to: string, chatType: "direct" | "group" = "direct") =>
      upsertSessionEntryCore(
        { storePath, sessionKey: SESSION_KEY },
        {
          sessionId: "older-session",
          updatedAt: 1,
          chatType,
          delivery: normalizeSessionDeliveryState({
            context: delivery(to),
            origin: { provider: "telegram", from: to, to, accountId: "work", chatType },
          }),
        },
      ),
  };
}

type ChatHistory = ReturnType<typeof createChatHistory>;

it.each<{
  name: string;
  arrange: (chat: ChatHistory) => Promise<unknown>;
  unreadable?: boolean;
  dmScope?: "per-channel-peer";
  source?: string;
}>([
  {
    name: "uses the chat that wrote to the session",
    arrange: (chat) => chat.inbound("1001"),
    source: "telegram:1001",
  },
  {
    name: "keeps the chat's own channel id, which some channels report as the delivered chat",
    arrange: async (chat) => {
      await chat.inbound("1001", { nativeChannelId: "D123" });
      await chat.report("1002");
    },
    source: "D123",
  },
  {
    name: "keeps that chat after a report to another chat replaced the last route",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("1002");
    },
    source: "telegram:1001",
  },
  {
    name: "keeps that chat across a reset that follows such a report",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("1002");
      await chat.inbound("1001", { body: "/new" });
      await chat.report("1002");
    },
    source: "telegram:1001",
  },
  {
    name: "ignores the kept report route when another person writes to the pinned main session",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("1002");
      await chat.inbound("1003", { body: "/new", pinnedToOwner: true });
    },
    source: "telegram:1001",
  },
  {
    name: "ignores a kept group report route when another person writes to the pinned main session",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("-1002", "group");
      await chat.inbound("1003", { body: "/new", pinnedToOwner: true });
    },
    source: "telegram:1001",
  },
  {
    name: "uses none when a kept group report route is the only marked chat",
    arrange: async (chat) => {
      await chat.olderReport("-1002", "group");
      await chat.inbound("1003", { body: "/new", pinnedToOwner: true });
    },
  },
  {
    name: "ignores a kept route to the same person through another account",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("1003", "direct", "other");
      await chat.inbound("1003", { body: "/new", pinnedToOwner: true });
    },
    source: "telegram:1001",
  },
  {
    name: "uses none for an older session that only knows its last report",
    arrange: (chat) => chat.olderReport("1002"),
  },
  {
    name: "uses the direct chat itself when one person wrote only in a thread of it",
    arrange: (chat) => chat.inbound("1001", { threadId: "11" }),
    source: "telegram:1001",
  },
  {
    name: "uses the direct chat itself when one person wrote both in it and in its threads",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.inbound("1001", { threadId: "11" });
      await chat.inbound("1001", { threadId: "12" });
    },
    source: "telegram:1001",
  },
  {
    name: "uses none when several chats wrote to the session",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.inbound("1002");
    },
  },
  {
    name: "uses none when another chat wrote before the upgrade",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.inbound("1002");
      await chat.upgrade();
      await chat.inbound("1001");
    },
  },
  {
    name: "uses the only chat again once it writes after the upgrade",
    arrange: async (chat) => {
      await chat.inbound("1001");
      await chat.report("1002");
      await chat.upgrade();
      await chat.inbound("1001");
    },
    source: "telegram:1001",
  },
  {
    name: "keeps a group that wrote after a report to another group",
    arrange: async (chat) => {
      await chat.inbound("-1001", { chatType: "group" });
      await chat.report("-1002", "group");
    },
    source: "telegram:-1001",
  },
  {
    name: "uses a new thread whose first message was routed as its parent channel",
    arrange: async (chat) => {
      await chat.inbound("-1001", { chatType: "group", routePeer: "-1000" });
      await chat.inbound("-1001", { chatType: "group" });
    },
    source: "telegram:-1001",
  },
  {
    name: "uses none when several groups wrote to the session",
    arrange: async (chat) => {
      await chat.inbound("-1001", { chatType: "group" });
      await chat.inbound("-1002", { chatType: "group" });
    },
  },
  {
    name: "uses none when that chat has since moved to its own session",
    arrange: (chat) => chat.inbound("1001"),
    dmScope: "per-channel-peer",
  },
  {
    name: "still runs with none when the chat records cannot be read",
    arrange: (chat) => chat.inbound("1001"),
    unreadable: true,
  },
])("scheduled run source chat: $name", async ({ arrange, unreadable, dmScope, source }) => {
  const storePath = path.join(tempDirs.make("run-conversation-"), "sessions.json");
  await arrange(createChatHistory(storePath));
  const sessionEntry = loadExactSessionEntry({ storePath, sessionKey: SESSION_KEY })?.entry;
  const sessionId = expectDefined(sessionEntry, "arranged session").sessionId;
  const observed = await conversationRegistry.resolveObservedSessionConversation({
    agentId: "main",
    sessionId,
    sessionKey: SESSION_KEY,
    storePath,
  });
  expect(observed?.threadId).toBeUndefined();
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "telegram" }),
          threading: {
            buildToolContext: ({ context }: { context: ChannelThreadingContext }) => ({
              currentChannelId: context.NativeChannelId ?? context.To,
            }),
          },
        },
      },
    ]),
  );
  const cfg = { session: { dmScope } };
  const scheduledToolPolicy = { version: 1, mode: "trusted" } as const;
  const job = {
    ...makeCronReceiptJob("run-conversation-wiring", "main"),
    payload: { kind: "agentTurn" as const, message: "check", toolsAllow: ["message"] },
    delivery: { mode: "announce" as const, channel: "telegram" as const, to: "1002" },
    scheduledToolPolicy,
  };
  const occurrence = await admitScheduledOccurrence({ cfg, job, agentId: "main", trigger: "cron" });
  const params = createScheduledTurnParams({
    sessionEntry,
    sessionId,
    storePath,
    job,
    occurrence,
    cfg,
  });

  if (unreadable) {
    vi.spyOn(conversationRegistry, "resolveObservedSessionConversation").mockRejectedValueOnce(
      new Error("conversation records unavailable"),
    );
  }

  const execution = await prepareReplyTurnExecution(params, "run-conversation-test");
  try {
    const auth = resolveMessageActionTurnAuthorization({
      token: execution.scheduledMessageActionTurnCapability,
      agentId: "main",
      runId: "run-conversation-test",
      sessionKey: SESSION_KEY,
      sessionId,
    });
    expect(auth).toBeDefined();
    expect(auth?.toolContext).toBeUndefined();
    expect(auth?.runConversation).toEqual(
      source && {
        accountId: "work",
        toolContext: expect.objectContaining({
          currentChannelProvider: "telegram",
          currentChannelId: source,
        }),
      },
    );
  } finally {
    await execution.close();
  }
});
