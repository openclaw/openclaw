import { Routes, type APIGuildMember, type APIMessage } from "discord-api-types/v10";
import { formatInboundMediaUnavailableText } from "openclaw/plugin-sdk/channel-inbound";
import { isRecentOutboundMessageIdentity } from "openclaw/plugin-sdk/channel-outbound";
import type { ContextVisibilityMode } from "openclaw/plugin-sdk/config-contracts";
import { parseDateStringTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { createChannelHistoryWindow } from "openclaw/plugin-sdk/reply-history";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { getGuildMember, Message, MessageType } from "../internal/discord.js";
import type { DiscordHistoryEditWindow } from "./history-edits.js";
import {
  createDiscordHistorySenderProvenance,
  filterDiscordHistoryEntriesForContext,
  resolveDiscordHistoryMediaIds,
  type DiscordHistoryEntry,
} from "./message-handler.history.js";
import {
  isBoundThreadBotSystemMessage,
  shouldIgnoreBoundThreadWebhookMessage,
} from "./message-handler.preflight-helpers.js";
import { resolveDiscordPreflightPluralKitInfo } from "./message-handler.preflight-pluralkit.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.types.js";
import { formatDiscordMessageHistoryText, resolveDiscordMessageText } from "./message-text.js";
import { resolveDiscordSenderIdentity } from "./sender-identity.js";

type HistoryMessage = APIMessage & {
  guild_id?: string;
  member?: Pick<APIGuildMember, "roles" | "nick">;
};

export async function recoverDiscordChannelHistory(params: {
  ctx: DiscordMessagePreflightContext;
  sessionStartedAt?: number;
  isCurrent: () => boolean;
  mode: ContextVisibilityMode;
  isSenderAllowed: Parameters<typeof filterDiscordHistoryEntriesForContext>[0]["isSenderAllowed"];
  historyEdits?: DiscordHistoryEditWindow;
}): Promise<{
  entries: DiscordHistoryEntry[];
  capturedEntries: ReturnType<
    ReturnType<typeof createChannelHistoryWindow<DiscordHistoryEntry>>["capture"]
  >;
}> {
  const { ctx, isCurrent } = params;
  if (ctx.historyLimit <= 0 || !isCurrent()) {
    return { entries: [], capturedEntries: [] };
  }
  const excludedIds = new Set([ctx.message.id, ...(ctx.sourceMessageIds ?? [])]);
  if (ctx.canonicalMessageId) {
    excludedIds.add(ctx.canonicalMessageId);
  }
  let remaining = ctx.historyLimit + excludedIds.size - 1;
  let before = ctx.message.id;
  const triggerTimestamp = parseDateStringTimestampMs(ctx.message.timestamp);
  const guildId = ctx.data.guild?.id ?? ctx.data.guild_id;
  const cachedMedia = new Map(
    createChannelHistoryWindow({ historyMap: ctx.guildHistories })
      .capture({ historyKey: ctx.messageChannelId, limit: ctx.historyLimit })
      .map((recording) => [recording.entry.messageId, { entry: recording.entry, recording }]),
  );
  const members = new Map<string, Pick<APIGuildMember, "roles" | "nick">>();
  const roleAllowList = (ctx.channelConfig?.nameRules ?? [ctx.channelConfig]).flatMap(
    (rule) => rule?.roles ?? ctx.guildInfo?.roles ?? [],
  );
  const entries: DiscordHistoryEntry[] = [];
  try {
    while (remaining > 0 && isCurrent()) {
      const limit = Math.min(100, remaining);
      const page = (await ctx.client.rest.get(Routes.channelMessages(ctx.messageChannelId), {
        before,
        limit,
      })) as APIMessage[]; // SAFETY: Discord's list-messages route returns APIMessage[].
      if (!isCurrent()) {
        return { entries: [], capturedEntries: [] };
      }
      const window = page.slice(0, limit);
      remaining -= window.length;
      const candidates = window.flatMap((row: HistoryMessage) => {
        const timestamp = parseDateStringTimestampMs(row.timestamp);
        if (
          row.channel_id !== ctx.messageChannelId ||
          (row.guild_id && row.guild_id !== guildId) ||
          excludedIds.has(row.id) ||
          (/^\d+$/u.test(row.id) &&
            /^\d+$/u.test(ctx.message.id) &&
            BigInt(row.id) >= BigInt(ctx.message.id)) ||
          timestamp === undefined ||
          (triggerTimestamp !== undefined && timestamp > triggerTimestamp) ||
          (params.sessionStartedAt !== undefined && timestamp < params.sessionStartedAt) ||
          row.type === MessageType.ChatInputCommand ||
          row.type === MessageType.ContextMenuCommand ||
          row.author.id === ctx.botUserId
        ) {
          return [];
        }
        excludedIds.add(row.id);
        const message = new Message(ctx.client, row);
        const quoteBody = resolveDiscordMessageText(message, { includeForwarded: true });
        const body = formatDiscordMessageHistoryText(message, quoteBody);
        if (
          !body ||
          isRecentOutboundMessageIdentity({
            channel: "discord",
            accountId: ctx.accountId,
            conversationId: ctx.messageChannelId,
            messageId: row.id,
            ...(row.webhook_id ? { sourceId: row.webhook_id } : {}),
          }) ||
          shouldIgnoreBoundThreadWebhookMessage({
            threadId: ctx.messageChannelId,
            webhookId: message.webhookId,
            threadBinding: ctx.threadBinding,
          }) ||
          isBoundThreadBotSystemMessage({
            isBoundThreadSession: Boolean(ctx.threadBinding && ctx.threadChannel),
            isBotAuthor: Boolean(row.author.bot),
            text: body,
          })
        ) {
          return [];
        }
        const mediaIds = resolveDiscordHistoryMediaIds(message);
        const cached = cachedMedia.get(row.id)?.entry;
        const media =
          mediaIds.length > 0 &&
          cached?.mediaIds?.length === mediaIds.length &&
          cached.mediaIds.every((id, index) => id === mediaIds[index])
            ? cached.media
            : undefined;
        const withMediaNotice = (text: string) =>
          mediaIds.length > (media?.length ?? 0)
            ? formatInboundMediaUnavailableText({
                body: text,
                notice: "[discord historical attachment unavailable]",
              })
            : text;
        const initial = withMediaNotice(body);
        const read = params.historyEdits?.track(
          message,
          {
            quoteBody,
            historyBody: initial,
            historyWithoutCaption: withMediaNotice(formatDiscordMessageHistoryText(message, "")),
          },
          (edited) => {
            const editedCaption = resolveDiscordMessageText(edited, { includeForwarded: true });
            return {
              quoteBody: editedCaption,
              historyBody: withMediaNotice(formatDiscordMessageHistoryText(edited, editedCaption)),
            };
          },
        );
        return [{ row, message, timestamp, initial, read, media }];
      });
      for (const { row, message, timestamp, initial, read, media } of candidates) {
        const needsPluralKitLookup = Boolean(
          ctx.discordConfig?.pluralkit?.enabled && message.webhookId,
        );
        const pluralkitInfo = needsPluralKitLookup
          ? await resolveDiscordPreflightPluralKitInfo({
              message,
              webhookId: message.webhookId,
              config: ctx.discordConfig?.pluralkit,
              abortSignal: ctx.abortSignal,
            })
          : null;
        if (needsPluralKitLookup && !isCurrent()) {
          return { entries: [], capturedEntries: [] };
        }
        const sender = resolveDiscordSenderIdentity({
          author: message.author!,
          member: row.member,
          pluralkitInfo,
        });
        let member = row.member;
        if (
          params.mode !== "all" &&
          roleAllowList.length > 0 &&
          !member &&
          guildId &&
          !params.isSenderAllowed({ ...sender, memberRoleIds: [] })
        ) {
          member = members.get(row.author.id);
          if (!member) {
            member = await getGuildMember(ctx.client.rest, guildId, row.author.id);
            if (!isCurrent()) {
              return { entries: [], capturedEntries: [] };
            }
            members.set(row.author.id, member);
          }
        }
        const senderProvenance = createDiscordHistorySenderProvenance({
          sender,
          memberRoleIds: member?.roles ?? [],
        });
        entries.push({
          sender: sender.label,
          get body() {
            return read?.() ?? initial;
          },
          timestamp,
          messageId: row.id,
          senderProvenance,
          ...(media?.length ? { media } : {}),
        });
      }
      const nextBefore = window.at(-1)?.id;
      if (
        window.length < limit ||
        !nextBefore ||
        nextBefore === before ||
        (/^\d+$/u.test(nextBefore) && /^\d+$/u.test(before) && BigInt(nextBefore) >= BigInt(before))
      ) {
        break;
      }
      before = nextBefore;
    }
    if (!isCurrent()) {
      return { entries: [], capturedEntries: [] };
    }
    const selectedEntries = filterDiscordHistoryEntriesForContext({
      entries: entries.toReversed(),
      mode: params.mode,
      isSenderAllowed: params.isSenderAllowed,
    }).slice(-ctx.historyLimit);
    return {
      entries: selectedEntries,
      capturedEntries: selectedEntries.flatMap((entry) => {
        const cached = cachedMedia.get(entry.messageId);
        return cached ? [cached.recording] : [];
      }),
    };
  } catch (error) {
    ctx.runtime.error(
      danger(`discord: recent history omitted for ${ctx.messageChannelId}: ${String(error)}`),
    );
    return { entries: [], capturedEntries: [] };
  }
}
