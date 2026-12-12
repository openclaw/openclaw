import { PollLayoutType } from "discord-api-types/payloads/v10";
import type { RESTAPIPoll } from "discord-api-types/rest/v10";
import type { APIChannel } from "discord-api-types/v10";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  extensionForMime,
  normalizePollDurationHours,
  normalizePollInput,
  type PollInput,
} from "openclaw/plugin-sdk/media-runtime";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import type { ChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { resolveTextChunksWithFallback } from "openclaw/plugin-sdk/reply-payload";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isDiscordThreadChannelType } from "./channel-type.js";
import { chunkDiscordTextWithMode } from "./chunk.js";
import { createDiscordClient, resolveDiscordRest, type DiscordClientOpts } from "./client.js";
import { createChannelMessage, getChannel } from "./internal/api.messages.js";
import { createUserDmChannel } from "./internal/api.users.js";
import { DiscordError, RequestClient } from "./internal/rest.js";
import { resolveDiscordReplyMessageId, type DiscordReplyReference } from "./reply-reference.js";
import type { DiscordRetryRunner } from "./retry.js";
import {
  buildDiscordMessageRequest,
  resolveDiscordMessageFlags,
  resolveDiscordSendComponents,
  resolveDiscordSendEmbeds,
  type DiscordAllowedMentions,
  type DiscordSendEmbeds,
} from "./send.message-request.js";
import { fetchChannelPermissionsDiscord } from "./send.permissions.js";
import { DiscordSendError, type DiscordOutboundMediaOpts } from "./send.types.js";
import type { DiscordTarget } from "./target-parsing.js";
import { parseAndResolveDiscordTarget } from "./target-resolver.js";

const DISCORD_TEXT_LIMIT = 2000;
const DISCORD_MAX_STICKERS = 3;
const DISCORD_POLL_MAX_ANSWERS = 10;
const DISCORD_POLL_MAX_DURATION_HOURS = 32 * 24;
const DISCORD_MISSING_PERMISSIONS = 50013;
const DISCORD_CANNOT_DM = 50007;
const DISCORD_UPLOAD_TOO_LARGE = 40005;
const DISCORD_UPLOAD_TOO_LARGE_STATUS = 413;
const DISCORD_UPLOAD_TOO_LARGE_NOTICE =
  "Attachment skipped: Discord rejected the file as too large.";
const DISCORD_MEDIA_NOT_FOUND_STATUS = 404;
const DISCORD_MEDIA_NOT_FOUND_NOTICE =
  "Attachment skipped: failed to download the attachment (HTTP 404).";

function resolveRequiredDiscordSendPermissions(channelType: number | undefined, hasMedia: boolean) {
  const permissions = isDiscordThreadChannelType(channelType)
    ? ["ViewChannel", "SendMessagesInThreads"]
    : ["ViewChannel", "SendMessages"];
  if (hasMedia) {
    permissions.push("AttachFiles");
  }
  return permissions;
}

type DiscordRequest = DiscordRetryRunner;

export {
  buildDiscordMessageRequest,
  createDiscordMessageNonce,
  resolveDiscordMessageFlags,
  resolveDiscordSuppressEmbeds,
  resolveDiscordSendComponents,
  resolveDiscordSendEmbeds,
  stripUndefinedFields,
  SUPPRESS_NOTIFICATIONS_FLAG,
  type DiscordAllowedMentions,
  type DiscordSendComponents,
  type DiscordSendEmbeds,
} from "./send.message-request.js";
function normalizeReactionEmoji(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("emoji required");
  }
  const customMatch = trimmed.match(/^<a?:([^:>]+):(\d+)>$/);
  const identifier = customMatch
    ? `${customMatch[1]}:${customMatch[2]}`
    : trimmed.replace(/[\uFE0E\uFE0F]/g, "");
  return encodeURIComponent(identifier);
}

function normalizeStickerIds(raw: string[]) {
  const ids = normalizeStringEntries(raw);
  if (ids.length === 0) {
    throw new Error("At least one sticker id is required");
  }
  if (ids.length > DISCORD_MAX_STICKERS) {
    throw new Error("Discord supports up to 3 stickers per message");
  }
  return ids;
}

function normalizeEmojiName(raw: string, label: string) {
  const name = raw.trim();
  if (!name) {
    throw new Error(`${label} is required`);
  }
  return name;
}

function normalizeDiscordPollInput(input: PollInput): RESTAPIPoll {
  const poll = normalizePollInput(input, {
    maxOptions: DISCORD_POLL_MAX_ANSWERS,
  });
  const duration = normalizePollDurationHours(poll.durationHours, {
    defaultHours: 24,
    maxHours: DISCORD_POLL_MAX_DURATION_HOURS,
  });
  return {
    question: { text: poll.question },
    answers: poll.options.map((answer) => ({ poll_media: { text: answer } })),
    duration,
    allow_multiselect: poll.maxSelections > 1,
    layout_type: PollLayoutType.Default,
  };
}

function isDiscordUploadTooLargeError(err: unknown) {
  return (
    err instanceof DiscordError &&
    (err.discordCode === DISCORD_UPLOAD_TOO_LARGE || err.status === DISCORD_UPLOAD_TOO_LARGE_STATUS)
  );
}

function isDiscordMediaNotFoundError(err: unknown) {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === "http_error" &&
    (err as { status?: unknown }).status === DISCORD_MEDIA_NOT_FOUND_STATUS
  );
}

function buildDiscordMediaFallbackText(text: string, notice: string) {
  return text.trim() ? `${text}\n\n[${notice}]` : notice;
}

async function buildDiscordSendError(
  err: unknown,
  ctx: {
    channelId: string;
    cfg: OpenClawConfig;
    rest: RequestClient;
    token: string;
    hasMedia: boolean;
  },
) {
  if (!(err instanceof DiscordError)) {
    return err;
  }
  const code = err.discordCode;
  if (code === DISCORD_CANNOT_DM) {
    return new DiscordSendError(
      `discord dm failed: user blocks dms or privacy settings disallow it (code=${code})`,
      { status: err.status, discordCode: code },
    );
  }
  if (code !== DISCORD_MISSING_PERMISSIONS) {
    return err;
  }

  let missing: string[] = [];
  let probedChannelType: number | undefined;
  try {
    const permissions = await fetchChannelPermissionsDiscord(ctx.channelId, {
      rest: ctx.rest,
      token: ctx.token,
      cfg: ctx.cfg,
    });
    probedChannelType = permissions.channelType;
    const current = new Set(permissions.permissions);
    const required = resolveRequiredDiscordSendPermissions(probedChannelType, ctx.hasMedia);
    missing = required.filter((permission) => !current.has(permission));
  } catch {
    /* ignore permission probe errors */
  }

  const status = err.status;
  const apiDetails = `code=${code} status=${status}`;
  const probeSummary = resolveRequiredDiscordSendPermissions(probedChannelType, ctx.hasMedia).join(
    "/",
  );
  const missingLabel = missing.length
    ? `discord missing permissions in channel ${ctx.channelId}: ${missing.join(", ")}`
    : `discord missing permissions in channel ${ctx.channelId}; permission check did not identify missing ${probeSummary}`;
  return new DiscordSendError(
    `${missingLabel} (${apiDetails}). bot might be blocked by channel/thread overrides, archived thread state, reply target visibility, or app-role position`,
    {
      status,
    },
  );
}

async function resolveChannelId(
  rest: RequestClient,
  recipient: Pick<DiscordTarget, "kind" | "id">,
  request: DiscordRequest,
): Promise<{ channelId: string; dm?: boolean }> {
  if (recipient.kind === "channel") {
    return { channelId: recipient.id };
  }
  const dmChannel = await request(() => createUserDmChannel(rest, recipient.id), "dm-channel", {
    allowDmOpenThrottleRetry: true,
  });
  if (!dmChannel?.id) {
    throw new Error("Failed to create Discord DM channel");
  }
  return { channelId: dmChannel.id, dm: true };
}

async function resolveDiscordTargetChannelId(
  raw: string,
  opts: DiscordClientOpts & { cfg: OpenClawConfig },
): Promise<{ channelId: string; dm?: boolean }> {
  const cfg = requireRuntimeConfig(opts.cfg, "Discord target channel resolution");
  const recipient = await parseAndResolveDiscordTarget(
    raw,
    { cfg, accountId: opts.accountId },
    { defaultKind: "channel" },
  );
  const { rest, request } = createDiscordClient(opts);
  return await resolveChannelId(rest, recipient, request);
}

export async function resolveDiscordChannel(
  rest: RequestClient,
  channelId: string,
): Promise<APIChannel | undefined> {
  return getChannel(rest, channelId).catch(() => undefined);
}

export function buildDiscordTextChunks(
  text: string,
  opts: { maxLinesPerMessage?: number; chunkMode?: ChunkMode; maxChars?: number } = {},
): string[] {
  if (!text) {
    return [];
  }
  const chunks = chunkDiscordTextWithMode(text, {
    maxChars: opts.maxChars ?? DISCORD_TEXT_LIMIT,
    maxLines: opts.maxLinesPerMessage,
    chunkMode: opts.chunkMode,
  });
  return resolveTextChunksWithFallback(text, chunks);
}

export type DiscordSendProgress = (
  result: { id: string; channel_id: string },
  kind: "text" | "media" | "card",
  replyToId?: string,
) => Promise<void> | void;

type DiscordTextSendParams = {
  rest: RequestClient;
  channelId: string;
  text: string;
  request: DiscordRequest;
  reply?: DiscordReplyReference;
  maxLinesPerMessage?: number;
  components?: Parameters<typeof resolveDiscordSendComponents>[0]["components"];
  embeds?: DiscordSendEmbeds;
  allowedMentions?: DiscordAllowedMentions;
  chunkMode?: ChunkMode;
  silent?: boolean;
  suppressEmbeds?: boolean;
  maxChars?: number;
  onResult?: DiscordSendProgress;
  onPlatformSendDispatch?: () => Promise<void>;
  assertPlatformSendAuthorized?: () => void;
};

type DiscordChunkSendResult = {
  id: string;
  channel_id: string;
  platformMessageIds: string[];
};

type DiscordFirstUpload = {
  files: NonNullable<Parameters<typeof buildDiscordMessageRequest>[0]["files"]>;
  onRejected: (error: unknown) => Promise<DiscordChunkSendResult>;
};

async function sendDiscordChunks(
  params: DiscordTextSendParams,
  upload?: DiscordFirstUpload,
): Promise<DiscordChunkSendResult> {
  const chunks = buildDiscordTextChunks(params.text, params);
  if (!chunks.length) {
    chunks.push("");
  }
  const platformMessageIds: string[] = [];
  let primary: { id: string; channel_id: string } | undefined;
  for (const [index, chunk] of chunks.entries()) {
    const isFirst = index === 0;
    // Media tails have always skipped blank chunks; empty text-only sends still reject.
    if (upload && !isFirst && !chunk.trim()) {
      continue;
    }
    const files = isFirst ? upload?.files : undefined;
    const components = resolveDiscordSendComponents({ ...params, text: chunk, isFirst });
    const embeds = resolveDiscordSendEmbeds({ ...params, isFirst });
    if (!chunk.trim() && !components?.length && !embeds?.length && !files?.length) {
      throw new Error("Message must be non-empty for Discord sends");
    }
    const replyToId = resolveDiscordReplyMessageId(params.reply, isFirst);
    const kind = files ? "media" : components?.length || embeds?.length ? "card" : "text";
    const body = buildDiscordMessageRequest({
      endpoint: "create-message",
      text: chunk,
      components,
      embeds,
      files,
      allowedMentions: params.allowedMentions,
      flags: resolveDiscordMessageFlags({
        silent: params.silent,
        suppressEmbeds: params.suppressEmbeds && !embeds?.length,
      }),
      replyTo: replyToId,
    });
    let result: { id: string; channel_id: string };
    try {
      result = await params.request(
        async () => {
          await params.onPlatformSendDispatch?.();
          params.assertPlatformSendAuthorized?.();
          return createChannelMessage(params.rest, params.channelId, { body });
        },
        files ? "media" : "text",
        { safety: "nonce-protected-create" },
      );
    } catch (error) {
      // Only a rejected first multipart create can fall back; later sends and ACK callbacks cannot replay it.
      if (files && upload) {
        return upload.onRejected(error);
      }
      throw error;
    }
    await params.onResult?.(result, kind, replyToId);
    if (result.id) {
      platformMessageIds.push(result.id);
    }
    // Preserve the public result identity: first attachment versus last text message.
    primary = upload ? (primary ?? result) : result;
  }
  if (!primary) {
    throw new Error("Discord send failed (empty chunk result)");
  }
  return { ...primary, platformMessageIds };
}

type DiscordMediaSendParams = DiscordTextSendParams &
  DiscordOutboundMediaOpts & {
    mediaUrl: string;
    filename?: string;
    maxBytes?: number;
  };

async function sendDiscordMedia(params: DiscordMediaSendParams) {
  let media;
  try {
    media = await loadOutboundMediaFromUrl(params.mediaUrl, {
      maxBytes: params.maxBytes,
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: params.mediaLocalRoots,
      mediaReadFile: params.mediaReadFile,
    });
  } catch (error) {
    if (!isDiscordMediaNotFoundError(error) || !params.text.trim()) {
      throw error;
    }
    // Nothing has been sent to Discord yet; preserve the reply text and native reply link.
    return sendDiscordChunks({
      ...params,
      text: buildDiscordMediaFallbackText(params.text, DISCORD_MEDIA_NOT_FOUND_NOTICE),
      components: undefined,
      embeds: undefined,
    });
  }
  const resolvedFileName =
    params.filename?.trim() ||
    media.fileName ||
    (media.contentType ? `upload${extensionForMime(media.contentType) ?? ""}` : "") ||
    "upload";
  return sendDiscordChunks(params, {
    files: [{ data: media.buffer, name: resolvedFileName, contentType: media.contentType }],
    onRejected(error) {
      if (!isDiscordUploadTooLargeError(error)) {
        throw error;
      }
      // The multipart request is all-or-nothing. Attachment-coupled presentation must not accompany text fallback.
      return sendDiscordChunks({
        ...params,
        text: buildDiscordMediaFallbackText(params.text, DISCORD_UPLOAD_TOO_LARGE_NOTICE),
        components: undefined,
        embeds: undefined,
      });
    },
  });
}

function buildReactionIdentifier(emoji: { id?: string | null; name?: string | null }) {
  if (emoji.id && emoji.name) {
    return `${emoji.name}:${emoji.id}`;
  }
  return emoji.name ?? "";
}

export {
  buildDiscordSendError,
  buildReactionIdentifier,
  createDiscordClient,
  normalizeDiscordPollInput,
  normalizeEmojiName,
  normalizeReactionEmoji,
  normalizeStickerIds,
  resolveChannelId,
  resolveDiscordTargetChannelId,
  resolveDiscordRest,
  sendDiscordMedia,
  sendDiscordChunks as sendDiscordText,
};
