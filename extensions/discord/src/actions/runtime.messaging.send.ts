import { readBooleanParam } from "openclaw/plugin-sdk/boolean-param";
import {
  assertMediaNotDataUrl,
  jsonResult,
  readPositiveIntegerParam,
  readStringArrayParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import {
  buildOutboundSessionContext,
  sendDurableMessageBatch,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isDiscordThreadChannelType } from "../channel-type.js";
import { coerceDiscordComponentParam, readDiscordComponentSpec } from "../components.js";
import {
  createReusableDiscordReplyReference,
  resolveDiscordReplyReference,
} from "../reply-reference.js";
import { sendDiscordComponentMessage } from "../send.components.js";
import { DiscordThreadInitialMessageError } from "../send.js";
import * as discordMessagingActionRuntime from "../send.js";
import type { DiscordSendComponents, DiscordSendEmbeds } from "../send.shared.js";
import type { DiscordSendResult } from "../send.types.js";
import { resolveDiscordChannelId } from "../target-parsing.js";
import type { DiscordMessagingActionContext } from "./runtime.messaging.shared.js";
import { readDiscordAutoArchiveDurationParam } from "./runtime.shared.js";

function resolveActionReplyReference(ctx: DiscordMessagingActionContext, replyToId?: string) {
  const reply = ctx.options?.reply;
  // Host-resolved facts own physical-send scope. Raw-only plugin callers keep
  // their longstanding reusable reply semantics when no host fact exists.
  return reply
    ? resolveDiscordReplyReference({
        replyToId: reply.replyToId,
        replyToIdSource: reply.source,
        replyToMode: reply.source === "implicit" ? reply.mode : undefined,
      })
    : createReusableDiscordReplyReference(replyToId);
}

export async function handleDiscordMessageSendAction(ctx: DiscordMessagingActionContext) {
  switch (ctx.action) {
    case "sticker": {
      if (!ctx.isActionEnabled("stickers")) {
        throw new Error("Discord stickers are disabled.");
      }
      const to = readStringParam(ctx.params, "to", { required: true });
      const content = readStringParam(ctx.params, "content", { trim: false });
      const stickerIds = readStringArrayParam(ctx.params, "stickerIds", {
        required: true,
        label: "stickerIds",
      });
      const result = await discordMessagingActionRuntime.sendStickerDiscord(
        to,
        stickerIds,
        ctx.withOpts({ content, ...(ctx.params.silent === true ? { silent: true } : {}) }),
      );
      return jsonResult({ ok: true, result });
    }
    case "sendMessage": {
      if (!ctx.isActionEnabled("messages")) {
        throw new Error("Discord message sends are disabled.");
      }
      const to = readStringParam(ctx.params, "to", { required: true });
      const asVoice = ctx.params.asVoice === true;
      const silent = ctx.params.silent === true;
      const suppressEmbeds =
        ctx.params.suppressEmbeds === undefined ? undefined : ctx.params.suppressEmbeds === true;
      const rawComponents = coerceDiscordComponentParam(ctx.params.components);
      const componentRecord = asOptionalRecord(rawComponents);
      const componentSpec =
        componentRecord && Object.keys(componentRecord).length > 0
          ? readDiscordComponentSpec(componentRecord)
          : null;
      const components: DiscordSendComponents | undefined =
        Array.isArray(rawComponents) || typeof rawComponents === "function"
          ? (rawComponents as DiscordSendComponents)
          : undefined;
      const mediaUrl =
        readStringParam(ctx.params, "mediaUrl", { trim: false }) ??
        readStringParam(ctx.params, "path", { trim: false }) ??
        readStringParam(ctx.params, "filePath", { trim: false });
      const rawEmbeds = ctx.params.embeds;
      const embeds: DiscordSendEmbeds | undefined = Array.isArray(rawEmbeds)
        ? (rawEmbeds as DiscordSendEmbeds)
        : undefined;
      const content = readStringParam(ctx.params, "content", {
        required: !asVoice && !componentSpec && !components && !embeds?.length && !mediaUrl,
        allowEmpty: true,
        trim: false,
      });
      const filename = readStringParam(ctx.params, "filename");
      const replyTo = readStringParam(ctx.params, "replyTo");
      const threadName = readStringParam(ctx.params, "threadName");
      const sessionKey = readStringParam(ctx.params, "__sessionKey");
      const agentId = readStringParam(ctx.params, "__agentId");

      const sendOptions = {
        ...ctx.withOpts(),
        reply: resolveActionReplyReference(ctx, replyTo),
        silent,
        mediaAccess: ctx.options?.mediaAccess,
        mediaLocalRoots: ctx.options?.mediaLocalRoots,
        mediaReadFile: ctx.options?.mediaReadFile,
      };
      const sendNative = async (deliveredText: string) => {
        if (componentSpec) {
          if (asVoice) {
            throw new Error("Discord components cannot be sent as voice messages.");
          }
          if (embeds?.length) {
            throw new Error("Discord components cannot include embeds.");
          }
          const normalizedContent = deliveredText.trim() ? deliveredText : undefined;
          const payload = componentSpec.text
            ? componentSpec
            : { ...componentSpec, text: normalizedContent };
          return await sendDiscordComponentMessage(to, payload, {
            ...sendOptions,
            sessionKey,
            agentId,
            mediaUrl,
            filename,
            ...(suppressEmbeds === undefined ? {} : { suppressEmbeds }),
          });
        }
        if (asVoice) {
          if (!mediaUrl) {
            throw new Error(
              "Voice messages require a media file reference (mediaUrl, path, or filePath).",
            );
          }
          if (deliveredText.trim()) {
            throw new Error(
              "Voice messages cannot include text content (Discord limitation). Remove the content parameter.",
            );
          }
          assertMediaNotDataUrl(mediaUrl);
          return await discordMessagingActionRuntime.sendVoiceMessageDiscord(
            to,
            mediaUrl,
            sendOptions,
          );
        }
        return await discordMessagingActionRuntime.sendMessageDiscord(to, deliveredText, {
          ...sendOptions,
          mediaUrl,
          filename,
          components,
          embeds,
          ...(suppressEmbeds === undefined ? {} : { suppressEmbeds }),
        });
      };
      let result: DiscordSendResult;
      const native: { send?: Promise<DiscordSendResult>; text: string } = { text: content ?? "" };
      if (content?.trim() || mediaUrl) {
        // Keep native component factories and chunk semantics inside their transport.
        // The existing durable owner, not the action caller, settles destination history.
        const delivered = await sendDurableMessageBatch({
          cfg: ctx.cfg,
          channel: "discord",
          to,
          accountId: ctx.accountId,
          payloads: [{ text: content ?? "", ...(mediaUrl ? { mediaUrl } : {}) }],
          session: buildOutboundSessionContext({ cfg: ctx.cfg, sessionKey, agentId }),
          onPayload: (payload) => {
            native.text = payload.text;
          },
          reply: ctx.options?.reply,
          mediaAccess: ctx.options?.mediaAccess,
          skipQueue: true,
          deps: {
            discord: async () => {
              // The native sender already owns chunking and component factories.
              // Adapter fanout consumes that one complete receipt, never sends again.
              return await (native.send ??= sendNative(native.text));
            },
          },
        });
        if (delivered.status === "failed" || delivered.status === "partial_failed") {
          throw delivered.error;
        }
        if (!native.send) {
          return jsonResult({
            status: "suppressed",
            reason: delivered.status === "suppressed" ? delivered.reason : "no_visible_result",
          });
        }
        result = await native.send;
      } else {
        // Native-only output has no honest text/media representation for history.
        result = await sendNative(content ?? "");
      }
      const payload = {
        ok: true,
        result,
        ...(componentSpec ? { components: true } : asVoice ? { voiceMessage: true } : {}),
      };
      const target = asVoice ? to : (result.receipt?.threadId ?? to);
      if (!threadName) {
        return jsonResult(payload);
      }
      const ignored = (reason: string) =>
        jsonResult({
          ...payload,
          warning: `Discord threadName was ignored because ${reason}.`,
        });
      if (!ctx.isActionEnabled("channels")) {
        return ignored("Discord channel management is disabled");
      }

      let channelId: string;
      try {
        channelId = resolveDiscordChannelId(target);
      } catch {
        return ignored("the send target is not a channel/thread");
      }

      try {
        const channel = await discordMessagingActionRuntime.fetchChannelInfoDiscord(
          channelId,
          ctx.withOpts(),
        );
        if (!isDiscordThreadChannelType(channel.type)) {
          return ignored("the send target is not a thread");
        }
        const renamed = await discordMessagingActionRuntime.editChannelDiscord(
          { channelId, name: threadName },
          ctx.withOpts(),
        );
        return jsonResult({
          ...payload,
          threadRename: { ok: true, channelId, name: renamed.name ?? threadName },
        });
      } catch (error) {
        return jsonResult({
          ...payload,
          warning: `Discord message was sent, but thread rename failed: ${formatErrorMessage(error)}`,
        });
      }
    }

    case "threadCreate": {
      if (!ctx.isActionEnabled("threads")) {
        throw new Error("Discord threads are disabled.");
      }
      const channelId = ctx.resolveChannelId();
      const name = readStringParam(ctx.params, "name", { required: true });
      const messageId = readStringParam(ctx.params, "messageId");
      const content = readStringParam(ctx.params, "content", { trim: false });
      const autoArchiveMinutes = readDiscordAutoArchiveDurationParam(
        ctx.params,
        "autoArchiveMinutes",
      );
      const appliedTags = readStringArrayParam(ctx.params, "appliedTags");
      const payload = {
        name,
        messageId,
        autoArchiveMinutes,
        content,
        appliedTags,
      };
      try {
        const { initialMessageDelivery, ...thread } =
          await discordMessagingActionRuntime.createThreadDiscord(
            channelId,
            payload,
            ctx.withOpts(),
          );
        return jsonResult({
          ok: true,
          thread,
          ...(initialMessageDelivery ? { threadSnapshot: "creation", initialMessageDelivery } : {}),
        });
      } catch (error) {
        if (error instanceof DiscordThreadInitialMessageError) {
          const initialMessageDelivery = error.initialMessageDelivery;
          return jsonResult({
            ok: true,
            partial: true,
            thread: error.thread,
            warning: `${error.initialMessageWarning}.`,
            initialMessageError: error.initialMessageError,
            ...(initialMessageDelivery ? { initialMessageDelivery } : {}),
          });
        }
        throw error;
      }
    }
    case "threadList": {
      if (!ctx.isActionEnabled("threads")) {
        throw new Error("Discord threads are disabled.");
      }
      const guildId = readStringParam(ctx.params, "guildId", {
        required: true,
      });
      const rawChannelId = readStringParam(ctx.params, "channelId");
      const channelId = rawChannelId ? resolveDiscordChannelId(rawChannelId) : undefined;
      const includeArchived = readBooleanParam(ctx.params, "includeArchived");
      const before = readStringParam(ctx.params, "before");
      const limit = readPositiveIntegerParam(ctx.params, "limit");
      if (channelId) {
        await ctx.assertReadTargetAllowed({
          guildId,
          channelId,
          requireGuildMetadata: includeArchived !== true,
        });
      } else {
        await ctx.assertGuildReadTargetAllowed({
          guildId,
          channelTargetRequiredMessage:
            "Discord active thread lists require a wildcard channel allowlist so each read target can be authorized.",
        });
      }
      const query = { guildId, channelId, includeArchived, before, limit };
      const response = await discordMessagingActionRuntime.listThreadsDiscord(
        query,
        ctx.withOpts(),
      );
      // Discord's active-thread endpoint is guild-wide even when the caller
      // supplies a parent channel. Never return sibling threads or members.
      const threads =
        channelId && includeArchived !== true
          ? await ctx.filterActiveThreadList({ guildId, channelId, value: response })
          : response;
      const archived = includeArchived === true;
      const record = asOptionalRecord(threads);
      const threadItems = Array.isArray(record?.threads) ? record.threads : [];
      const hasMore = record?.has_more === true;
      const archiveTimestamp =
        archived && hasMore
          ? asOptionalRecord(asOptionalRecord(threadItems[threadItems.length - 1])?.thread_metadata)
              ?.archive_timestamp
          : undefined;
      const nextBefore =
        typeof archiveTimestamp === "string" && archiveTimestamp.trim()
          ? archiveTimestamp
          : undefined;
      return jsonResult({
        ok: true,
        threads,
        complete: !hasMore,
        hasMore,
        returnedCount: threadItems.length,
        source: archived ? "discord.threadList.archived" : "discord.threadList.active",
        query: {
          guildId,
          ...(channelId ? { channelId } : {}),
          includeArchived: archived,
          ...(before ? { before } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        ...(nextBefore ? { nextBefore } : {}),
      });
    }
    case "threadReply": {
      if (!ctx.isActionEnabled("threads")) {
        throw new Error("Discord threads are disabled.");
      }
      const channelId = ctx.resolveChannelId();
      const content = readStringParam(ctx.params, "content", {
        required: true,
        trim: false,
      });
      const mediaUrl = readStringParam(ctx.params, "mediaUrl");
      const replyTo = readStringParam(ctx.params, "replyTo");
      const result = await discordMessagingActionRuntime.sendMessageDiscord(
        `channel:${channelId}`,
        content,
        {
          ...ctx.withOpts(),
          mediaUrl,
          mediaAccess: ctx.options?.mediaAccess,
          mediaLocalRoots: ctx.options?.mediaLocalRoots,
          mediaReadFile: ctx.options?.mediaReadFile,
          reply: resolveActionReplyReference(ctx, replyTo),
          ...(ctx.params.silent === true ? { silent: true } : {}),
        },
      );
      return jsonResult({ ok: true, result });
    }
    default:
      return undefined;
  }
}
