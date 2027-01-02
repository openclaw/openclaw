import path from "node:path";
import { ChannelType, GatewayDispatchEvents, type APIMessage } from "discord-api-types/v10";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, Message, MessageType } from "../internal/discord.js";
import { setDiscordRuntime } from "../runtime.js";
import { createDiscordHistoryEditWindow } from "./history-edits.js";
import { DiscordMessageUpdateListener } from "./listeners.js";
import { buildDiscordMessageProcessContext as buildProcessContext } from "./message-handler.context.js";
import type { DiscordHistoryEntry } from "./message-handler.history.js";
import { preflightDiscordMessage } from "./message-handler.preflight.js";
import {
  createDiscordPreflightArgs,
  createDiscordMessage,
  createGuildEvent,
  createGuildTextClient,
} from "./message-handler.preflight.test-helpers.js";
import type { DiscordMessagePreflightContext as PreflightContext } from "./message-handler.preflight.types.js";
import { createBaseDiscordMessageContext as baseContext } from "./message-handler.test-harness.js";

const startedAt = Date.parse("2026-01-01T00:00:00.000Z");
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterAll(async () => {
    await closeOpenClawAgentDatabasesAsync(sessionRoot);
    cleanup();
  });
});
const sessionRoot = tempDirs.make("discord-native-history-");

function nativeMessage(
  id: number,
  content = `discussion-${id}`,
  overrides: Partial<APIMessage> = {},
): APIMessage {
  const message = createDiscordMessage({
    id: String(id),
    channelId: "c1",
    content,
    author: { id: "111", username: "alice", bot: false },
    timestamp: new Date(startedAt + id * 10).toISOString(),
  }).rawData;
  return {
    ...message,
    author: { ...message.author, global_name: "Alice" },
    ...overrides,
  };
}

function cachedEntry(id: string, body: string): DiscordHistoryEntry {
  return {
    messageId: id,
    sender: "Alice",
    body,
    senderProvenance: { id: "111", memberRoleIds: [] },
  };
}

async function recentContext({
  messages = [],
  get = vi.fn().mockResolvedValue(messages),
  cached = [],
  messageChannelId = "c1",
  ...overrides
}: Record<string, unknown> & {
  get?: ReturnType<typeof vi.fn>;
  messages?: APIMessage[];
  cached?: DiscordHistoryEntry[];
  messageChannelId?: string;
} = {}) {
  return await baseContext(
    {
      historyLimit: 20,
      messageChannelId,
      message: {
        id: "1000",
        channelId: messageChannelId,
        timestamp: new Date(startedAt + 10_000).toISOString(),
        attachments: [],
      },
      client: { rest: { get } },
      guildHistories: new Map([["c1", cached]]),
      ...overrides,
    },
    { storePath: path.join(tempDirs.make("case-", sessionRoot), "sessions.json") },
  );
}

const buildContext = async (ctx: PreflightContext) =>
  (await buildProcessContext({ ctx, text: "addressed current turn", mediaList: [] }))?.ctxPayload ??
  null;

async function history(options: Parameters<typeof recentContext>[0]) {
  return buildContext(await recentContext(options));
}

const writeSession = (
  ctx: PreflightContext,
  entry: Partial<Parameters<typeof upsertSessionEntry>[0]["entry"]> = {},
) =>
  upsertSessionEntry({
    agentId: ctx.route.agentId,
    storePath: ctx.cfg.session?.store,
    sessionKey: ctx.boundSessionKey ?? ctx.route.sessionKey,
    entry: {
      sessionId: "history-session",
      updatedAt: startedAt,
      sessionStartedAt: startedAt,
      ...entry,
    },
  });

describe("Discord native recent history through process context", () => {
  beforeEach(() => {
    setDiscordRuntime(createPluginRuntimeMock());
  });

  it("keeps the latest native caption and cached attachment on the same selected row", async () => {
    const attachment = {
      id: "image-899",
      filename: "delivery.png",
      url: "https://cdn.discordapp.com/attachments/delivery.png",
      proxy_url: "https://media.discordapp.net/attachments/delivery.png",
      size: 12,
      content_type: "image/png",
    };
    const original = nativeMessage(899, "Thursday", {
      attachments: [attachment],
      embeds: [{ title: "Removed link preview", description: "Removed description" }],
      edited_timestamp: "2026-01-01T00:00:09.000200Z",
    });
    const laterRest = nativeMessage(900, "REST caption", {
      edited_timestamp: "2026-01-01T00:00:09.000350Z",
    });
    const client = new Client(
      { clientId: "777", token: "fixture" },
      { listeners: [new DiscordMessageUpdateListener()] },
    );
    const edit = (
      content: string | undefined,
      revision: string | null,
      overrides: Partial<APIMessage> = {},
    ) =>
      client.dispatchGatewayEvent(GatewayDispatchEvents.MessageUpdate, {
        id: original.id,
        channel_id: original.channel_id,
        author: original.author,
        edited_timestamp: revision,
        content,
        ...overrides,
      });
    const image = { path: "/fixture/delivery.png", contentType: "image/png", messageId: "899" };
    vi.spyOn(client.rest, "get").mockImplementation(async (url: string) => {
      if (url === "/channels/c1/messages") {
        return [laterRest, original];
      }
      await edit("stale before REST revision", "2026-01-01T00:00:09.000100Z", { id: laterRest.id });
      await edit("Friday", "2026-01-01T01:00:09.000300+01:00");
      await edit("stale during lookup", "2026-01-01T00:00:09.000250Z");
      return { roles: ["333"], nick: "Reviewer" };
    });
    const ctx = await recentContext({
      client,
      cached: [
        { ...cachedEntry("899", "Thursday"), mediaIds: ["attachment:image-899"], media: [image] },
      ],
      channelConfig: { allowed: true, roles: ["333"] },
    });
    ctx.cfg = { ...ctx.cfg, channels: { discord: { contextVisibility: "allowlist" } } };
    const historyEdits = createDiscordHistoryEditWindow(client, "c1");
    const stop = historyEdits.subscribe();
    const retention = new AbortController();
    try {
      const { payload, selected, read } = await (async () => {
        try {
          const result = await buildProcessContext({
            ctx,
            text: "Which day?",
            mediaList: [],
            historyEdits,
          });
          const finalized = result?.ctxPayload;
          expect(finalized?.InboundHistory?.map((row) => row.messageId)).toEqual(["899", "900"]);
          expect(finalized?.InboundHistory?.[1]?.body).toBe("REST caption");
          const row = finalized!.InboundHistory![0]!;
          expect(row.body).toContain("Friday");
          expect(row.media).toEqual([image]);
          const pending = historyEdits.replyOptions(finalized!, 20, new Message(client, original));
          expect(pending?.replyTarget?.entry).toBe(row);
          expect(pending?.replyTarget?.readNewerCaption()?.body).toContain("Friday");
          expect(pending?.replyTarget?.readNewerCaption()?.body).not.toContain("Thursday");
          return {
            payload: finalized,
            selected: row,
            read: pending?.retainQueuedRows?.(() => [row], retention.signal),
          };
        } finally {
          stop();
        }
      })();
      await edit("Saturday", "2026-01-01T00:00:09.000500Z");
      await edit("stale queued edit", "2026-01-01T00:00:09.000400Z");
      await edit("same instant", "2025-12-31T19:00:09.000500-05:00");
      await edit("no revision", null);
      await edit("bad revision", "2026-02-30T00:00:09.000600Z");
      await edit("not this channel", "2026-01-01T00:00:09.000600Z", { channel_id: "other" });
      await edit("not this author", "2026-01-01T00:00:09.000700Z", {
        author: { ...original.author, id: "222" },
      });
      const latest = selected.body.replace("Friday", "Saturday");
      expect(read?.(selected)).toBe(latest);
      expect(payload?.BodyForAgent).toBe("Which day?");
      await edit("", "2026-01-01T00:00:09.000800Z", { embeds: [] });
      const cleared = read?.(selected);
      expect(cleared).toContain("<media:image>");
      expect(cleared).not.toMatch(
        /Removed link preview|Removed description|Thursday|Friday|Saturday/,
      );
      await edit("", "2026-01-01T00:00:09.000900Z");
      expect(read?.(selected)).toBe(cleared);
      await edit(undefined, "2026-01-01T00:00:09.000910Z", {
        embeds: [{ title: "New preview" }],
      });
      expect(read?.(selected)).toContain("New preview");
      await edit(undefined, "2026-01-01T00:00:09.000920Z", { embeds: [] });
      expect(read?.(selected)).toBe(cleared);
      expect(selected.media).toEqual([image]);
      retention.abort();
      await edit("after settlement", "2026-01-01T00:00:10.000000Z");
      expect(read?.(selected)).toBe(cleared);
    } finally {
      retention.abort();
    }
  });

  it.each(["bounded", "empty", "disabled"] as const)(
    "keeps the native reply target editable when ordinary history is %s",
    async (kind) => {
      const original = nativeMessage(899, "Thursday");
      const client = new Client(
        { clientId: "777", token: "fixture" },
        { listeners: [new DiscordMessageUpdateListener()] },
      );
      const get = vi
        .spyOn(client.rest, "get")
        .mockResolvedValue(kind === "bounded" ? [nativeMessage(900)] : [original]);
      const ctx = await recentContext({
        client,
        historyLimit: kind === "disabled" ? 0 : 1,
        message: new Message(
          client,
          nativeMessage(1000, "Which day?", {
            type: MessageType.Reply,
            message_reference: { message_id: original.id, channel_id: "c1", guild_id: "g1" },
            referenced_message: original,
          }),
        ),
      });
      if (kind === "empty") {
        await writeSession(ctx, { sessionStartedAt: startedAt + 9_000 });
      }
      const historyEdits = createDiscordHistoryEditWindow(client, "c1");
      const stop = historyEdits.subscribe();
      const retention = new AbortController();
      const edit = (content: string, edited_timestamp: string) =>
        client.dispatchGatewayEvent(GatewayDispatchEvents.MessageUpdate, {
          id: original.id,
          channel_id: original.channel_id,
          author: original.author,
          content,
          edited_timestamp,
        });
      try {
        const target = await (async () => {
          try {
            const result = await buildProcessContext({
              ctx,
              text: "Which day?",
              mediaList: [],
              historyEdits,
            });
            const payload = result!.ctxPayload;
            expect(payload).toMatchObject({ ReplyToId: original.id, ReplyToBody: "Thursday" });
            expect(payload.InboundHistory?.map((entry) => entry.messageId)).toEqual(
              kind === "disabled" ? undefined : kind === "bounded" ? ["900"] : [],
            );
            const pending = historyEdits.replyOptions(
              payload,
              ctx.historyLimit,
              new Message(client, original),
            );
            const selected = pending?.replyTarget;
            expect(selected?.entry.messageId).toBe(original.id);
            pending?.retainQueuedRows?.(() => [selected!.entry], retention.signal);
            return selected!;
          } finally {
            stop();
          }
        })();
        await edit("Friday", "2026-01-01T00:00:09.500000Z");
        expect(target.readNewerCaption()?.body).toBe("Friday");
        retention.abort();
        await edit("after settlement", "2026-01-01T00:00:09.600000Z");
        expect(target.readNewerCaption()?.body).toBe("Friday");
        if (kind === "disabled") {
          expect(get).not.toHaveBeenCalled();
        }
      } finally {
        retention.abort();
      }
    },
  );

  it("keeps quiet ingress quiet, then excludes each debounced original without losing its current text", async () => {
    const base = await recentContext();
    const get = vi.fn(async () => [
      nativeMessage(999, "interleaved discussion"),
      nativeMessage(998, "first batch original"),
      nativeMessage(997, "quiet earlier discussion"),
    ]);
    const client = createGuildTextClient("c1");
    Object.assign(client, { rest: { get } });
    const quiet = new Message(client, nativeMessage(997, "quiet earlier discussion"));
    const first = new Message(client, nativeMessage(998, "first batch original"));
    const current = new Message(
      client,
      nativeMessage(1000, "<@777> addressed current turn", {
        mentions: [{ ...nativeMessage(1000).author, id: "777", username: "openclaw" }],
      }),
    );
    const event = (message: Message) =>
      createGuildEvent({
        channelId: "c1",
        guildId: "g1",
        author: message.author,
        message,
      });
    const preflight = {
      ...createDiscordPreflightArgs({
        cfg: base.cfg,
        discordConfig: {},
        client,
        botUserId: "777",
        data: event(quiet),
      }),
      runtime: base.runtime,
      historyLimit: 2,
      guildEntries: { g1: { channels: { c1: { enabled: true, requireMention: true } } } },
    };

    expect(await preflightDiscordMessage(preflight)).toBeNull();
    expect(get).not.toHaveBeenCalled();
    const accepted = await preflightDiscordMessage({
      ...preflight,
      batch: [{ message: first }, { message: current }],
      data: event(current),
    });
    expect(accepted).not.toBeNull();
    const result = (
      await buildProcessContext({
        ctx: accepted!,
        text: accepted!.messageText,
        mediaList: accepted!.preparedMedia,
      })
    )?.ctxPayload;

    expect(result?.BodyForAgent).toContain("first batch original");
    expect(result?.BodyForAgent).toContain("addressed current turn");
    expect(result?.Body?.match(/first batch original/gu)).toHaveLength(1);
    expect(result?.InboundHistory?.map((entry) => entry.messageId)).toEqual(["997", "999"]);
    expect(get).toHaveBeenCalledWith("/channels/c1/messages", { before: "1000", limit: 3 });
  });

  it.each(["users", "roles", "roles of a second entry"] as const)(
    "filters native history by %s, resolving cold roles and retaining permitted bots",
    async (access) => {
      const roles = access !== "users";
      const rule = { allowed: true, [roles ? "roles" : "users"]: [roles ? "333" : "111"] };
      const body = roles ? "role-permitted discussion" : "permitted bot discussion";
      const messages = roles
        ? [nativeMessage(900, body)]
        : [
            nativeMessage(900, "blocked discussion", {
              author: { ...nativeMessage(900).author, id: "222" },
            }),
            nativeMessage(899, body, { author: { ...nativeMessage(899).author, bot: true } }),
          ];
      const get = vi.fn(async (route: string) =>
        route === "/channels/c1/messages" ? messages : { roles: ["333"], nick: "Reviewer" },
      );
      const ctx = await recentContext({
        get,
        historyLimit: roles ? 20 : 2,
        discordConfig: roles ? {} : { allowBots: "mentions" },
        channelConfig:
          access === "roles of a second entry"
            ? { allowed: true, nameRules: [{ allowed: true }, rule] }
            : rule,
      });
      ctx.cfg = {
        ...ctx.cfg,
        channels: { discord: { contextVisibility: roles ? "allowlist" : "allowlist_quote" } },
      };
      const result = await buildContext(ctx);
      expect(result?.InboundHistory).toEqual([
        expect.objectContaining({ messageId: roles ? "900" : "899", body }),
      ]);
      expect(result?.Body).toContain(body);
      expect(result?.Body).not.toContain("blocked discussion");
      if (roles) {
        expect(get).toHaveBeenCalledWith("/guilds/g1/members/111");
      } else {
        expect(get).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["unchanged-image", "replacement-image"])(
    "uses native edits and deletions while validating cached media against %s",
    async (attachmentId) => {
      const cached = cachedEntry("900", "stale caption");
      cached.mediaIds = ["attachment:unchanged-image"];
      cached.media = [
        {
          messageId: "900",
          path: "/tmp/unchanged-image.png",
          contentType: "image/png",
          kind: "image",
        },
      ];
      const fresh = nativeMessage(900, "current caption", {
        edited_timestamp: new Date(startedAt + 9_500).toISOString(),
        attachments: [
          {
            id: attachmentId,
            filename: "image.png",
            size: 40,
            url: "https://cdn.discordapp.com/image.png",
            proxy_url: "https://media.discordapp.net/image.png",
            content_type: "image/png",
          },
        ],
      });
      const result = await history({
        messages: [fresh],
        cached: [cachedEntry("899", "deleted discussion"), cached],
      });

      expect(result?.Body).toContain("current caption");
      expect(result?.Body).not.toContain("stale caption");
      expect(result?.Body).not.toContain("deleted discussion");
      expect(result?.InboundHistory).toEqual([
        expect.objectContaining({
          messageId: "900",
          body: expect.stringContaining("current caption"),
        }),
      ]);
      if (attachmentId === "unchanged-image") {
        expect(result?.InboundHistory?.[0]?.media).toEqual(cached.media);
        expect(result?.Body).not.toContain("historical attachment unavailable");
      } else {
        expect(result?.InboundHistory?.[0]?.media).toBeUndefined();
        expect(result?.Body).toContain("historical attachment unavailable");
      }
    },
  );

  it("consumes original cached rows while preserving fresh attachment context", async () => {
    const selected = cachedEntry("900", "selected");
    const fresh = cachedEntry("901", "fresh image");
    fresh.mediaIds = ["attachment:fresh"];
    fresh.media = [{ path: "/tmp/fresh.png", kind: "image", messageId: "901" }];
    const ctx = await recentContext({ cached: [selected] });
    const get = vi.fn(async () => {
      ctx.guildHistories.get("c1")!.push(fresh);
      return [nativeMessage(900)];
    });
    Object.assign(ctx.client, { rest: { get } });
    const turn = await buildProcessContext({ ctx, text: "current", mediaList: [] });
    expect(turn?.ctxPayload.InboundHistory?.[0]).not.toBe(selected);
    createChannelHistoryWindow({ historyMap: ctx.guildHistories }).clear({
      historyKey: "c1",
      limit: 20,
      capturedEntries: turn!.capturedHistory,
    });
    get.mockImplementation(async () => [
      nativeMessage(901, "fresh image", {
        attachments: [
          {
            id: "fresh",
            filename: "fresh.png",
            size: 40,
            url: "https://cdn.discordapp.com/fresh.png",
            proxy_url: "https://media.discordapp.net/fresh.png",
            content_type: "image/png",
          },
        ],
      }),
    ]);
    const next = await buildContext(ctx);
    expect(next?.InboundHistory).toEqual([
      expect.objectContaining({ messageId: "901", media: fresh.media }),
    ]);
    expect(ctx.guildHistories.get("c1")).toEqual([fresh]);
  });

  it.each(["transport failure", "disabled history", "reset tombstone"])(
    "keeps the current turn without stale history on %s",
    async (reason) => {
      const failed = reason === "transport failure";
      const disabled = reason === "disabled history";
      const error = vi.fn();
      const get =
        failed || disabled
          ? vi.fn().mockRejectedValue(new Error(failed ? "Missing Access" : "must not fetch"))
          : vi.fn().mockResolvedValue([nativeMessage(900)]);
      const ctx = await recentContext({
        runtime: { log: vi.fn(), error },
        get,
        historyLimit: disabled ? 0 : 20,
        cached: [cachedEntry("900", "stale private discussion")],
      });
      if (!failed && !disabled) {
        await writeSession(ctx, { updatedAt: 0 });
      }
      const result = await buildContext(ctx);
      expect(result?.Body).toContain("addressed current turn");
      expect(result?.Body).not.toContain("stale private discussion");
      expect(result?.InboundHistory).toEqual(disabled ? undefined : []);
      if (failed) {
        expect(error).toHaveBeenCalledWith(expect.stringContaining("recent history omitted"));
      } else {
        expect(get).not.toHaveBeenCalled();
      }
    },
  );

  it("excludes pre-reset messages using the bound session rather than the channel route", async () => {
    const ctx = await recentContext({
      boundSessionKey: "agent:main:subagent:bound",
      messages: [nativeMessage(900), nativeMessage(899)],
    });
    await writeSession(ctx, {
      lifecycleRevision: "reset-revision",
      updatedAt: startedAt + 9_000,
      sessionStartedAt: startedAt + 9_000,
    });
    const result = await buildContext(ctx);

    expect(result?.InboundHistory?.map((entry) => entry.messageId)).toEqual(["900"]);
    expect(result?.Body).not.toContain("discussion-899");
    expect(result?.SessionKey).toBe(ctx.boundSessionKey);
  });

  it.each(["abort", "policy"] as const)(
    "does not publish fetched context after %s changes while awaiting REST",
    async (kind) => {
      const controller = new AbortController();
      let policyCurrent = true;
      const ctx = await recentContext({
        abortSignal: controller.signal,
        isPolicyCurrent: () => policyCurrent,
      });
      await writeSession(ctx, { lifecycleRevision: "before" });
      const get = vi.fn(async () => {
        if (kind === "abort") {
          controller.abort();
        } else {
          policyCurrent = false;
        }
        return [nativeMessage(900)];
      });
      Object.assign(ctx.client, { rest: { get } });

      expect(await buildContext(ctx)).toBeNull();
    },
  );

  it("reads only the active thread, not its parent, and ignores cross-room and future rows", async () => {
    const get = vi.fn().mockResolvedValue([
      nativeMessage(1000, "current duplicate", { channel_id: "thread-1" }),
      nativeMessage(999, "future discussion", {
        channel_id: "thread-1",
        timestamp: new Date(startedAt + 11_000).toISOString(),
      }),
      nativeMessage(900, "thread discussion", { channel_id: "thread-1" }),
      nativeMessage(899, "parent discussion"),
    ]);
    const ctx = await recentContext({
      messageChannelId: "thread-1",
      threadChannel: { id: "thread-1", name: "Thread" },
      threadParentId: "c1",
      threadParentName: "general",
      threadParentType: ChannelType.GuildText,
      channelConfig: { allowed: true, includeThreadStarter: false },
      get,
    });
    const result = await buildContext(ctx);

    expect(result?.InboundHistory?.map((entry) => entry.messageId)).toEqual(["900"]);
    expect(result?.Body).not.toContain("parent discussion");
    expect(result?.Body).not.toContain("future discussion");
    expect(get).toHaveBeenCalledWith("/channels/thread-1/messages", { before: "1000", limit: 20 });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("leaves ordinary auto-thread parent history excluded", async () => {
    const get = vi.fn().mockResolvedValue({ thread: { id: "auto-thread-1" } });
    const result = await history({
      channelConfig: { allowed: true, autoThread: true },
      get,
      cached: [cachedEntry("900", "parent discussion")],
    });

    expect(result).toMatchObject({ MessageThreadId: "auto-thread-1", ThreadParentId: "c1" });
    expect(result?.Body).not.toContain("parent discussion");
    expect(get.mock.calls.some(([route]) => route === "/channels/c1/messages")).toBe(false);
  });
});
