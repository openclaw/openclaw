import type { ChannelOutboundContext } from "openclaw/plugin-sdk/channel-contract";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  listMessageReceiptPlatformIds,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { resolveTextChunksWithFallback } from "openclaw/plugin-sdk/reply-payload";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { convertMarkdownTables } from "openclaw/plugin-sdk/text-chunking";
import { getMattermostRuntime, getOptionalMattermostRuntime } from "../runtime.js";
import { createMattermostAccountClient, resolveMattermostAccount } from "./accounts.js";
import {
  createMattermostDirectChannelWithRetry,
  createMattermostPost,
  fetchMattermostChannelByName,
  fetchMattermostMe,
  fetchMattermostUserByUsername,
  fetchMattermostUserTeams,
  parseMattermostApiStatus,
  uploadMattermostFile,
  type MattermostUser,
} from "./client.js";
import {
  buildButtonProps,
  resolveInteractionCallbackUrl,
  setInteractionSecret,
} from "./interactions.js";
import { loadOutboundMediaFromUrl, type OpenClawConfig } from "./runtime-api.js";
import { parseMattermostTarget, resolveMattermostOpaqueTarget } from "./target-resolution.js";

type MattermostSendOpts = Pick<
  ChannelOutboundContext,
  "assertDirectAdapterHandoff" | "onPlatformSendDispatch" | "mediaAccess"
> & {
  cfg: OpenClawConfig;
  botToken?: string;
  baseUrl?: string;
  accountId?: string;
  mediaUrl?: string;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  workspaceDir?: string;
  /** Fail the send if media cannot be loaded/uploaded instead of posting text-only. */
  requireMediaUpload?: boolean;
  replyToId?: string;
  props?: Record<string, unknown>;
  buttons?: Array<unknown>;
  attachmentText?: string;
  /** Report the provider-finalized send before later fallible bookkeeping. */
  onDeliveryResult?: (result: MattermostSendResult) => Promise<void> | void;
};

export type MattermostSendResult = {
  messageId: string;
  channelId: string;
  receipt: MessageReceipt;
  content: string;
};

const MATTERMOST_BOT_USER_CACHE_MAX_ENTRIES = 64;
const MATTERMOST_TARGET_CACHE_MAX_ENTRIES = 1024;
const botUserCache = new Map<string, MattermostUser>();
const userByNameCache = new Map<string, MattermostUser>();
const channelByNameCache = new Map<string, string>();
const dmChannelCache = new Map<string, string>();

function cacheOutboundEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  // Cache reads stay insertion ordered; only a newly resolved value refreshes
  // recency before the oldest retained entry is pruned.
  cache.delete(key);
  cache.set(key, value);
  pruneMapToMaxSize(cache, maxEntries);
}

function cacheKey(baseUrl: string, token: string): string {
  return `${baseUrl}::${token}`;
}

export async function sendMessageMattermost(
  to: string,
  text: string,
  opts: MattermostSendOpts,
): Promise<MattermostSendResult> {
  const core = getMattermostRuntime();
  const logger = core.logging.getChildLogger({ module: "mattermost" });
  const cfg = requireRuntimeConfig(opts?.cfg, "Mattermost send");
  const account = resolveMattermostAccount({
    cfg,
    accountId: opts.accountId,
  });

  // Keep lookup, DM creation, and delivery on the same account transport policy.
  const { client } = createMattermostAccountClient(account, opts, opts.assertDirectAdapterHandoff);
  const dmRetryOptions = account.config.dmChannelRetry;

  let channelId: string;
  try {
    const trimmedTo = normalizeOptionalString(to) ?? "";
    const opaqueTarget = await resolveMattermostOpaqueTarget({
      input: trimmedTo,
      client,
    });
    const target = parseMattermostTarget(opaqueTarget?.to ?? trimmedTo);
    const targetLogger = core.logging.shouldLogVerbose() ? logger : undefined;
    channelId = await (async (): Promise<string> => {
      if (target.kind === "channel") {
        return target.id;
      }
      if (target.kind === "channel-name") {
        const name = target.name;
        const key = `${cacheKey(client.baseUrl, client.token)}::channel::${normalizeLowercaseStringOrEmpty(name)}`;
        const cached = channelByNameCache.get(key);
        if (cached) {
          return cached;
        }
        const me = await fetchMattermostMe(client);
        const teams = await fetchMattermostUserTeams(client, me.id);
        for (const team of teams) {
          try {
            const channel = await fetchMattermostChannelByName(client, team.id, name);
            if (channel?.id) {
              cacheOutboundEntry(
                channelByNameCache,
                key,
                channel.id,
                MATTERMOST_TARGET_CACHE_MAX_ENTRIES,
              );
              return channel.id;
            }
          } catch (error) {
            if (parseMattermostApiStatus(error) !== 404) {
              throw error;
            }
          }
        }
        throw new Error(`Mattermost channel "#${name}" not found in any team the bot belongs to`);
      }
      let userId = target.id;
      if (!userId) {
        const username = target.username ?? "";
        const key = `${cacheKey(client.baseUrl, client.token)}::${normalizeLowercaseStringOrEmpty(username)}`;
        const cached = userByNameCache.get(key);
        if (cached?.id) {
          userId = cached.id;
        } else {
          const user = await fetchMattermostUserByUsername(client, username);
          cacheOutboundEntry(userByNameCache, key, user, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
          userId = user.id;
        }
      }
      const dmKey = `${cacheKey(client.baseUrl, client.token)}::dm::${userId}`;
      const cachedDm = dmChannelCache.get(dmKey);
      if (cachedDm) {
        return cachedDm;
      }
      const botKey = cacheKey(client.baseUrl, client.token);
      let botUser = botUserCache.get(botKey);
      if (!botUser) {
        botUser = await fetchMattermostMe(client);
        cacheOutboundEntry(botUserCache, botKey, botUser, MATTERMOST_BOT_USER_CACHE_MAX_ENTRIES);
      }
      const channel = await createMattermostDirectChannelWithRetry(client, [botUser.id, userId], {
        ...dmRetryOptions,
        onRetry: (attempt, delayMs, error) => {
          targetLogger?.warn?.(
            `DM channel creation retry ${attempt} after ${delayMs}ms: ${error.message}`,
          );
        },
      });
      cacheOutboundEntry(dmChannelCache, dmKey, channel.id, MATTERMOST_TARGET_CACHE_MAX_ENTRIES);
      return channel.id;
    })();
  } catch (error) {
    // Target preparation cannot have posted a message. Recheck outside its
    // retry history before returning the failure to delivery settlement.
    client.assertRequestCurrent?.();
    throw error;
  }

  const accountId = account.accountId;
  const mediaLimit = resolveChannelMediaLimit({
    cfg,
    channel: "mattermost",
    accountId,
    direction: "outbound",
  });
  client.assertRequestCurrent?.();

  let props = opts.props;
  if (!props && opts.buttons?.length) {
    setInteractionSecret(accountId, client.token);
    props = buildButtonProps({
      callbackUrl: resolveInteractionCallbackUrl(accountId, {
        gateway: cfg.gateway,
        interactions: account.config.interactions,
      }),
      accountId,
      channelId,
      buttons: opts.buttons,
      text: opts.attachmentText,
    });
  }
  let message = normalizeOptionalString(text) ?? "";
  let fileIds: string[] | undefined;
  let uploadError: Error | undefined;
  const mediaUrl = opts.mediaUrl?.trim();
  if (mediaUrl) {
    try {
      const media = await loadOutboundMediaFromUrl(mediaUrl, {
        maxBytes: mediaLimit.maxBytes,
        mediaAccess: opts.mediaAccess,
        mediaLocalRoots: opts.mediaLocalRoots,
        mediaReadFile: opts.mediaReadFile,
        workspaceDir: opts.workspaceDir,
      });
      const fileInfo = await uploadMattermostFile(client, {
        channelId,
        buffer: media.buffer,
        fileName: media.fileName ?? `upload${extensionForMime(media.contentType) ?? ""}`,
        contentType: media.contentType,
      });
      fileIds = [fileInfo.id];
    } catch (err) {
      client.assertRequestCurrent?.();
      uploadError = err instanceof Error ? err : new Error(String(err));
      // An unchecked URL fallback would bypass an explicit operator media cap.
      if (
        opts.requireMediaUpload ||
        (mediaLimit.source !== "platform" && mediaLimit.source !== "default")
      ) {
        throw new Error(`Mattermost media upload failed: ${uploadError.message}`, {
          cause: err,
        });
      }
      if (core.logging.shouldLogVerbose()) {
        logger.debug?.(
          `mattermost send: media upload failed, falling back to URL text: ${String(err)}`,
        );
      }
      message = [message, /^https?:\/\//i.test(mediaUrl) ? mediaUrl : ""]
        .filter(Boolean)
        .join("\n");
    }
  }

  if (message) {
    const tableMode = resolveMarkdownTableMode({
      cfg,
      channel: "mattermost",
      accountId,
    });
    message = convertMarkdownTables(message, tableMode);
  }

  if (!message && (!fileIds || fileIds.length === 0)) {
    if (uploadError) {
      throw new Error(`Mattermost media upload failed: ${uploadError.message}`, {
        cause: uploadError,
      });
    }
    throw new Error("Mattermost message is empty");
  }

  // Callers chunk text-only replies, but a file post carries its whole text. Split
  // long captions the same way: the first chunk goes with the file and the rest
  // follow as plain posts in the same thread.
  const messageParts =
    fileIds?.length && message
      ? resolveTextChunksWithFallback(
          message,
          core.channel.text.chunkMarkdownTextWithMode(
            message,
            core.channel.text.resolveTextChunkLimit(cfg, "mattermost", accountId, {
              fallbackLimit: account.textChunkLimit ?? 4000,
            }),
            core.channel.text.resolveChunkMode(cfg, "mattermost", accountId),
          ),
        )
      : [message];
  const kind = fileIds?.length ? "media" : opts.buttons?.length || props ? "card" : "text";
  type SentPost = { messageId: string; content: string; sentAt: number };
  const posts: SentPost[] = [];
  // Stamp each post once so progress reports and the returned receipt agree.
  const createResult = (sent: readonly SentPost[]): MattermostSendResult => ({
    messageId: sent[0]!.messageId,
    channelId,
    receipt: createMessageReceiptFromOutboundResults({
      results: sent.map(({ messageId }) => ({ channel: "mattermost", messageId, channelId })),
      kind,
      sentAt: sent[0]!.sentAt,
      ...(opts.replyToId ? { replyToId: opts.replyToId } : {}),
    }),
    content: sent.map((post) => post.content).join("\n"),
  });

  client.assertRequestCurrent?.();
  try {
    await opts.onPlatformSendDispatch?.();
  } catch (error) {
    client.assertRequestCurrent?.();
    throw error;
  }
  try {
    for (const [index, part] of messageParts.entries()) {
      const post = await createMattermostPost(client, {
        channelId,
        message: part,
        rootId: opts.replyToId,
        ...(index === 0 ? { fileIds, props } : {}),
      });
      posts.push({ messageId: post.id, content: post.message ?? part, sentAt: Date.now() });
      // Core must learn each provider identity before a later post or local
      // bookkeeping can fail.
      await opts.onDeliveryResult?.(createResult(posts.slice(-1)));
    }
    getOptionalMattermostRuntime()?.channel.activity.record({
      channel: "mattermost",
      accountId,
      direction: "outbound",
    });
  } catch (error: unknown) {
    if (posts.length === 0) {
      throw error;
    }
    // Earlier posts are already durable. Preserve their identities so callers do not
    // retry and duplicate visible messages when a later step fails.
    const sent = createResult(posts);
    throw createChannelPartialDeliveryError(error, {
      messageIds: listMessageReceiptPlatformIds(sent.receipt),
      receipt: sent.receipt,
      visibleReplySent: true,
      content: sent.content,
    });
  }
  return createResult(posts);
}
