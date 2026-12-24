import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, onTestFinished } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { initSessionState } from "../../auto-reply/reply/session.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveCurrentConversationByDelivery } from "../../config/sessions/conversation-registry.js";
import { deriveSessionMetaPatch } from "../../config/sessions/metadata.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readTranscriptEventMessage } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionHistorySnapshotAsync } from "../../gateway/session-history-state.js";
import { sendDurableMessageBatch } from "../../plugin-sdk/channel-outbound.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { projectTranscriptForModel } from "../../shared/transcript-model-context.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { runMessageAction } from "./message-action-runner.js";
import { executeSendAction } from "./outbound-send-service.js";
import { mirrorDeliveredSourceReplyToTranscript } from "./source-reply-mirror.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const dir of tempDirs.dirs) {
      await closeOpenClawAgentDatabasesAsync(dir);
    }
    cleanup();
  }),
);

const route = {
  sessionKey: "agent:main:telegram:direct:123",
  baseSessionKey: "agent:main:telegram:direct:123",
  recipientSessionExact: true,
  peer: { kind: "direct" as const, id: "123" },
  chatType: "direct" as const,
  from: "telegram:123",
  to: "123",
};

async function sendThroughPluginAction(
  handleAction: (cfg: OpenClawConfig) => Promise<AgentToolResult<unknown>>,
  sourceReplySessionKey?: string,
): Promise<{ coreSends: number; history: unknown[] }> {
  return await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-plugin-visible-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    let coreSends = 0;
    const plugin = {
      ...createOutboundTestPlugin({
        id: "telegram",
        outbound: {
          deliveryMode: "direct",
          sendText: async () => {
            coreSends++;
            return { channel: "telegram", messageId: "platform-message" };
          },
        },
        messaging: { resolveOutboundSessionRoute: () => route },
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send" as const] }),
        handleAction: async () => await handleAction(cfg),
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const params = { to: "123", message: "Visible plugin message" };
      await expect(
        executeSendAction({
          ...params,
          ctx: {
            cfg,
            channel: "telegram",
            channelPlugin: plugin,
            params,
            dryRun: false,
            transcriptRoute: route,
            idempotencyKey: "outer-action-identity",
            input: {
              cfg,
              action: "send",
              params,
              sessionKey: "agent:main:isolated-automation",
              sourceReplySessionKey,
            },
          },
        }),
      ).resolves.toMatchObject({ handledBy: "plugin" });
      const entry = loadSessionEntryReadOnly({ sessionKey: route.sessionKey, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: route.sessionKey,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      return {
        coreSends,
        history: events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : [])),
      };
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
}

const visibleRow = [{ type: "text", text: "Visible plugin message" }];

const sendDurablyUnderPolicyKey = async (cfg: OpenClawConfig) => {
  const sent = await sendDurableMessageBatch({
    cfg,
    channel: "telegram",
    to: "123",
    payloads: [{ text: "Visible plugin message" }],
    durability: "required",
    session: { key: "agent:main:isolated-automation" },
  });
  expect(sent.status).toBe("sent");
  return { content: [], details: { ok: true, messageId: "platform-message" } };
};

it("records a plugin action's durable send in destination history once", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey);
  expect(result).toEqual({ coreSends: 1, history: [visibleRow] });
});

it("does not record a plugin action's durable send into the run's own session", async () => {
  const result = await sendThroughPluginAction(sendDurablyUnderPolicyKey, route.sessionKey);
  expect(result).toEqual({ coreSends: 1, history: [] });
});

it("records a receipt-only plugin action in destination history once", async () => {
  const result = await sendThroughPluginAction(async () => ({
    content: [],
    details: { ok: true, messageId: "native-message" },
  }));
  expect(result).toEqual({ coreSends: 0, history: [visibleRow] });
});

it.each([
  { destination: "agent:main:main", history: [] },
  { destination: "agent:main:telegram:direct:456", history: [[{ type: "text", text: "Hi" }]] },
])("records a message-tool send into $destination only when it is another session", async (c) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const dir = tempDirs.make("openclaw-run-session-send-");
    const storePath = path.join(dir, "agents", "main", "sessions", "sessions.json");
    const cfg = { session: { store: storePath } };
    const destinationRoute = { ...route, sessionKey: c.destination, baseSessionKey: c.destination };
    const plugin = createOutboundTestPlugin({
      id: "telegram",
      outbound: {
        deliveryMode: "direct",
        sendText: async () => ({ channel: "telegram", messageId: "platform-message" }),
      },
      messaging: {
        targetResolver: { looksLikeId: () => true },
        resolveOutboundSessionRoute: () => destinationRoute,
      },
    });
    const registry = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const result = await runMessageAction({
        cfg,
        action: "send",
        params: { channel: "telegram", target: "123", message: "Hi" },
        sessionKey: "agent:main:telegram:direct:123",
        sourceReplySessionKey: "agent:main:main",
        agentId: "main",
      });
      expect(result).toMatchObject({ kind: "send", handledBy: "core" });
      const entry = loadSessionEntryReadOnly({ sessionKey: c.destination, storePath });
      const events = entry
        ? await loadTranscriptEvents({
            sessionKey: c.destination,
            sessionId: entry.sessionId,
            storePath,
          })
        : [];
      expect(events.map(readTranscriptEventMessage).flatMap((m) => (m ? [m.content] : []))).toEqual(
        c.history,
      );
    } finally {
      restoreActivePluginRegistrySnapshot(registry);
    }
  });
});

const accountId = "default";
const agentId = "main";

it("falls back to the pinned destination after a skipped nested write", async () => {
  const channel = "telegram";
  const result = await sendThroughPluginAction(async (cfg) => {
    const delivery = normalizeSessionDeliveryState({ context: { channel, to: "123", accountId } });
    for (const sessionId of ["first", "second"]) {
      await replaceSessionEntry(
        { agentId, sessionKey: "agent:main:" + sessionId, storePath: cfg.session!.store! },
        { sessionId, updatedAt: 1, chatType: "group", delivery },
      );
    }
    const nested = await commitConfirmedVisibleMessage({
      config: cfg,
      channel: "telegram",
      to: "123",
      route: null,
      payload: { text: "Delivered after hook" },
      deliveryId: "nested",
      payloadIndex: 0,
    });
    expect(nested).toMatchObject({
      skipped: true,
      diagnostics: expect.stringContaining("multiple current destinations"),
    });
    return { content: [], details: { ok: true, messageId: "platform-message" } };
  }, "agent:main:sender");
  expect(result.history).toEqual([[{ type: "text", text: "Delivered after hook" }]]);
});

const main = "main";
const group = "telegram:group:-100";
const g = "-100";
const dm = "123";
const ivan = "456";
const phone = "+12025550199";
const pubkey = "ab".repeat(32);
const userId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const member = "abcdef1234567890abcdefghij";
const matrixGuest = "@guest:example.test";
const slackRoom = "team:T01234567:channel:C01234567";
const slackSpace = {
  ChatType: "channel",
  From: "slack:channel:" + slackRoom,
  GroupSpace: "T01234567",
} as const;
const slackFallback = "Slack Channel (Workspace ID: T01234567, Channel ID: C01234567)";
const matrixChannel = {
  ChatType: "channel",
  From: "matrix:channel:!room:example.test",
  GroupChannel: "!room:example.test",
  GroupSubject: "Garden",
} as const;
const post = "@5678: Opening post";

it.each([
  ["nostr", "nostr:" + pubkey, pubkey],
  ["clickclack", "dm:" + userId, userId],
  ["feishu", "user:ou_example", "ou_example", undefined, { From: "feishu:ou_example" }],
  [
    "matrix",
    "room:!dm:example.test",
    matrixGuest,
    undefined,
    { From: "matrix:" + matrixGuest, NativeDirectUserId: matrixGuest },
  ],
  ["matrix", "room:!room:example.test", "Garden", undefined, matrixChannel],
  ["mattermost", "user:" + member, member],
  ["mattermost", "user:" + member, "Mattermost DM from " + member],
  ["msteams", "user:" + userId, userId],
  ["msteams", "user:" + userId, "29:opaque-sender"],
  [
    "msteams",
    "conversation:19:abc@thread.v2",
    "groupChat",
    undefined,
    { ChatType: "group", From: "msteams:group:19:abc@thread.v2", GroupSubject: "groupChat" },
  ],
  ["qa-channel", "dm:opaque-peer", "opaque-peer"],
  ["signal", "signal:" + userId, "uuid:" + userId],
  ["slack", "team:T01234567:user:W01234567", "W01234567", undefined, { From: "slack:W01234567" }],
  ["slack", slackRoom, "#C01234567", undefined, { ...slackSpace, GroupSubject: slackFallback }],
  ["slack", slackRoom, undefined, undefined, slackSpace],
  ["irc", "irc:guest", "guest!user@host.example.test", "guest"],
  ["x", "x:1234", post, undefined, { ChatType: "group", From: "x:group:1234", GroupSubject: post }],
  ["sms", "sms:" + phone, phone, phone],
  ["telegram", "telegram:@news", "@news", "@news"],
  ["imessage", "imessage:person@example.test", "person@example.test", "person@example.test"],
  ["nostr", "nostr:" + pubkey, "Ivan", "Ivan"],
] as const)("filters stored %s recipient %s (%s)", async (...args) => {
  const [channel, target, label, recipient, extra] = args;
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const cfg = { session: { store: storePath } };
    const sessionKey = "agent:main:main";
    const ctx = finalizeInboundContext({
      Body: "Hello",
      SessionKey: sessionKey,
      Provider: channel,
      Surface: channel,
      ChatType: "direct",
      From: target,
      OriginatingChannel: channel,
      OriginatingTo: target,
      AccountId: accountId,
      InboundAccessAuthorized: true,
      ConversationRouteContextObserved: true,
      ConversationLabel: label,
      ...extra,
    });
    await initSessionState({ cfg, commandAuthorized: false, ctx });
    const match = await resolveCurrentConversationByDelivery(
      { agentId, storePath },
      { channel, accountId, target },
    );
    expect(match).toMatchObject({
      conversation: ctx.ChatType === "direct" ? { label } : { kind: ctx.ChatType },
    });
    const rows: unknown[] = [];
    onTestFinished(onSessionTranscriptUpdate(({ message }) => rows.push(message)));
    await mirrorDeliveredSourceReplyToTranscript({
      cfg,
      agentId,
      sessionKey,
      channel,
      action: "send",
      actionParams: {},
      sentTo: { target },
      deliveredPayload: { ok: true, messageId: "sent" },
      deliveredPayloads: [{ text: "reply" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveProperty("openclawDeliveryMirror", {
      kind: "message-tool-send",
      channel,
      ...(recipient && { recipient }),
    });
  });
});

const matrixUsers = ["@ivan:example.test", "@guest:example.test"];
const matrixRoom = { roomId: "!dm:example.test" };
const lineGroup = "C0123456789abcdef0123456789abcdef";
const lineRoom = "R0123456789abcdef0123456789abcdef";
const server = { GroupSpace: "123456789012345678" };
const discordTargets = ["user:1", "user:2", "channel:1"];
const discordLabels = ["Ivan", undefined, undefined];
const threads = { parts: [{ threadId: "1" }, { threadId: "2" }] };
const names: Record<string, string> = {
  [g]: "Family",
  [dm]: "Owner",
  [ivan]: "Ivan",
  "1": "Ivan",
  "@ivan": "Ivan",
};
const known = [undefined, "Ivan", "Owner", "Ivan", undefined];
it.each([
  [main, undefined, "webchat", [ivan, ivan], ["Ivan", "Ivan"]],
  ["dashboard", undefined, "webchat", [phone], [phone], undefined, "whatsapp"],
  [main, dm, "webchat", ["789", ivan, dm, ivan, "888"], known],
  [main, dm, dm, [dm, ivan, ivan, dm], [null, "Ivan", "Ivan", null]],
  [main, dm, "thread", [dm], [null]],
  [group, g, g, [g, ivan], [null, "Ivan"]],
  [group, undefined, "webchat", [g, g, ivan], [null, null, "Ivan"]],
  [group, g, "topic", [g], ["Family"]],
  ["telegram:direct:123", dm, "webchat", [dm], [null]],
  ["direct:123", dm, "webchat", [dm], ["Owner"]],
  ["cron:job", undefined, undefined, [dm], ["Owner"]],
  [main, dm, "quote", [dm, ivan], [null, "Ivan"]],
  [main, undefined, "webchat", ["@some_news"], ["@some_news"], { chatId: "-1001234" }],
  [main, undefined, "webchat", matrixUsers, ["Ivan", undefined], matrixRoom, "matrix"],
  [main, undefined, "webchat", [dm], [undefined], { chatId: ivan }],
  [main, undefined, "webchat", [dm], [undefined], { receipt: threads }],
  [
    main,
    undefined,
    "webchat",
    ["channel:921"],
    ["#planning"],
    { channelId: "921" },
    "discord",
    { ...server, GroupChannel: "#planning" },
  ],
  [
    main,
    undefined,
    "webchat",
    ["channel:902"],
    [undefined],
    { channelId: "902" },
    "discord",
    server,
  ],
  [
    main,
    undefined,
    "webchat",
    [lineGroup],
    [undefined],
    { chatId: lineGroup },
    "line",
    { GroupSubject: lineGroup },
  ],
  [
    main,
    undefined,
    "webchat",
    [lineRoom],
    [undefined],
    { chatId: lineRoom },
    "line",
    { GroupSubject: lineRoom },
  ],
  [main, undefined, "webchat", discordTargets, discordLabels, { channelId: "99999" }, "discord"],
] as const)("%s (%s) %s → %j", async (...args) => {
  const [key, initial, origin, targets, labels, receipt, channel = "telegram", metadata] = args;
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir(), "openclaw-agent.sqlite");
    const dmScope = key.startsWith("direct:")
      ? "per-peer"
      : key.startsWith("telegram:direct")
        ? "per-channel-peer"
        : "main";
    const cfg: OpenClawConfig = { session: { store: storePath, dmScope } };
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:" + key;
    const scope = { agentId, sessionKey, sessionId: "parent", storePath };
    const chatType = key === group ? ("group" as const) : ("direct" as const);
    const delivery = initial
      ? normalizeSessionDeliveryState({ context: { channel, to: initial, accountId } })
      : undefined;
    const entry = { sessionId: scope.sessionId, updatedAt: Date.now(), delivery, chatType };
    await replaceSessionEntry(scope, entry);
    const inbound = targets[0] === "789" || channel === "whatsapp";
    if (inbound) {
      const owner = "agent:main:main";
      const title = "Weekend plans";
      for (const id of channel === "whatsapp" ? [phone] : [ivan, dm, "789"]) {
        const from = channel === "whatsapp" ? id : "telegram:" + id;
        await initSessionState({
          cfg,
          commandAuthorized: false,
          ctx: finalizeInboundContext({
            Body: "Hello",
            SessionKey: owner,
            Provider: channel,
            Surface: channel,
            ChatType: "direct",
            From: from,
            To: channel + ":bot",
            OriginatingChannel: channel,
            OriginatingTo: from,
            AccountId: accountId,
            InboundAccessAuthorized: true,
            ConversationRouteContextObserved: true,
            ConversationRoutePeerId: id,
            NativeDirectUserId: id,
            SenderId: id,
            SenderName: names[id],
            ConversationLabel: names[id] ? names[id] + " id:" + id : title,
          }),
        });
      }
      const ownerScope = { storePath, sessionKey: owner };
      await upsertSessionEntryCore(ownerScope, { label: title });
      if (owner === sessionKey) {
        for (const sessionId of ["second", "third"]) {
          await upsertSessionEntryCore(ownerScope, { sessionId });
          scope.sessionId = sessionId;
          entry.sessionId = sessionId;
        }
      }
    }
    const facade = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
      pluginId: channel,
      artifactBasename: "channel-plugin-api.ts",
    });
    const bundled = facade[channel + "Plugin"]!;
    const plugin: ChannelPlugin = {
      ...bundled,
      outbound: { deliveryMode: "direct" },
      messaging: {
        ...bundled.messaging,
        resolveOutboundSessionRoute: async (params) => {
          const dest = await bundled.messaging!.resolveOutboundSessionRoute!(params);
          if (!dest || inbound) {
            return dest;
          }
          const displayName = names[dest.peer.id.split(":")[0]!];
          return { ...dest, displayName };
        },
      },
      actions: {
        describeMessageTool: () => ({ actions: ["send" as const] }),
        handleAction: async ({ params }) => ({
          content: [],
          details: {
            ok: params.message !== "failed",
            messageId: params.message,
            receipt: origin === "quote" ? { parts: [], replyToId: "88" } : undefined,
            ...(receipt ?? { chatId: params.to }),
            ...(params.message === "partial" ? { sentBeforeError: true, error: "partial" } : {}),
          },
        }),
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(registry));
    setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
    if (metadata) {
      const peer = targets[0];
      const chatKey = channel === "discord" ? "discord:" + peer : "line:group:" + peer;
      const from = peer === lineRoom ? "line:room:" + peer : chatKey;
      const ctx = {
        Provider: channel,
        From: from,
        ChatType: channel === "discord" ? "channel" : "group",
        ...metadata,
      };
      const destKey = "agent:main:" + chatKey.toLowerCase();
      await replaceSessionEntry(
        { storePath, sessionKey: destKey },
        {
          ...deriveSessionMetaPatch({ ctx, sessionKey: destKey }),
          sessionId: "destination",
          updatedAt: 1,
        },
      );
    }
    const live: unknown[] = [];
    onTestFinished(
      onSessionTranscriptUpdate(({ target, message }) => {
        if (target.sessionKey === sessionKey && message) {
          live.push(message);
        }
      }),
    );
    const { workspaceDir } = state;
    const media = path.join(workspaceDir, "note.png");
    await fs.writeFile(media, createSolidPngBuffer(32, 32, { r: 80, g: 120, b: 160 }));
    const withFile = (i: number) =>
      !receipt && origin === "webchat" && (targets[i] === g || i === 1);
    const send = (target: string, message: string, file: boolean) =>
      runMessageAction({
        ...scope,
        cfg,
        action: "send",
        actionOrigin: "message-tool",
        mediaAccess: { localRoots: [workspaceDir], workspaceDir, readFile: fs.readFile },
        sourceReplySessionKey: sessionKey,
        sourceReplyFinal: true,
        messageActionAuthorization: {
          requesterAccountId: accountId,
          scheduled:
            key === "cron:job"
              ? { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} }
              : undefined,
          toolContext: origin
            ? {
                currentChannelProvider: origin === "webchat" ? origin : channel,
                currentChannelId: origin === "webchat" ? sessionKey : key === group ? g : dm,
                currentMessageId: "99",
                currentChatType: chatType,
                currentThreadTs: origin === "thread" ? "42" : undefined,
              }
            : undefined,
        },
        params: {
          channel,
          accountId,
          target,
          replyTo: origin === "quote" ? "88" : undefined,
          message,
          idempotencyKey: message,
          dryRun: message === "dry",
          threadId: origin === "topic" ? "77" : undefined,
          media: file ? media : undefined,
        },
      });
    const last = (keyToRead: string) =>
      deliveryContextFromSession(loadSessionEntryReadOnly({ sessionKey: keyToRead, storePath }))
        ?.to?.replace(/^telegram:/, "")
        .split(":")[0];
    for (const [i, to] of targets.entries()) {
      const result = await send(to, "answer" + i, withFile(i));
      if (receipt) {
        continue;
      }
      const dest =
        origin === "topic"
          ? sessionKey + ":topic:77"
          : key === "dashboard" || key === "cron:job" || (key === group && to === ivan)
            ? "agent:main:main"
            : sessionKey;
      expect(result).toMatchObject({ sessionRoute: { sessionKey: dest } });
      expect(last(sessionKey)).toBe(dest === sessionKey ? to : key === group ? g : undefined);
      if (dest !== sessionKey) {
        expect(last(dest)).toBe(to);
        const sessionId = loadSessionEntryReadOnly({ storePath, sessionKey: dest })!.sessionId;
        const events = await loadTranscriptEvents({ storePath, sessionKey: dest, sessionId });
        expect(events.filter(readTranscriptEventMessage)).toHaveLength(1);
      }
    }
    if (key === group && origin === "webchat") {
      for (const id of ["answer0", "failed", "partial", "dry"]) {
        await send(g, id, true);
      }
    }
    const target = { ...scope, sessionEntry: entry };
    const saved = (await readSessionHistorySnapshotAsync({ target, limit: 20 })).history.messages;
    for (const rows of [live, saved]) {
      expect(rows).toHaveLength(labels.length);
      labels.forEach((recipient, i) => {
        const row = rows[i];
        if (recipient === null) {
          expect(row).not.toHaveProperty("openclawDeliveryMirror.channel");
        } else {
          const marker = { kind: "message-tool-send", channel, ...(recipient && { recipient }) };
          expect(row).toHaveProperty("openclawDeliveryMirror", marker);
        }
        const text = "answer" + i;
        const content = readAssistantDisplayContent(row);
        if (withFile(i) && !recipient) {
          expect(content).toMatchObject([{ text }, { type: "image" }]);
        } else {
          expect(content).toMatchObject([{ text: withFile(i) ? text + "\nnote.png" : text }]);
        }
      });
    }
    expect(projectTranscriptForModel(live)).toEqual([]);
  });
});
