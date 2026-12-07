import type { ChannelOutboundContext } from "openclaw/plugin-sdk/channel-contract";
import {
  createMessageReceiptFromOutboundResults,
  createReplyToFanout,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { formatCliCommand } from "openclaw/plugin-sdk/cli-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { requireRuntimeConfig } from "openclaw/plugin-sdk/plugin-config-runtime";
import { normalizePollInput, type PollInput } from "openclaw/plugin-sdk/poll-runtime";
import { resolveChunkMode, resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveDefaultWhatsAppAccountId,
  resolveWhatsAppAccount,
  resolveWhatsAppMediaMaxBytes,
  type ResolvedWhatsAppAccount,
} from "./accounts.js";
import { getWhatsAppConnectionController } from "./connection-controller-runtime-context.js";
import { resolveWhatsAppDocumentFileName } from "./document-filename.js";
import {
  mergeWhatsAppAcceptedSendError,
  requireWhatsAppAcceptedSendResult,
  withWhatsAppLogicalDeliveryActivity,
  type WhatsAppSendResult,
} from "./inbound/send-result.js";
import type { ActiveWebListener, ActiveWebSendOptions } from "./inbound/types.js";
import { isWhatsAppNewsletterJid } from "./normalize-target.js";
import {
  normalizeWhatsAppPayloadText,
  prepareWhatsAppOutboundMedia,
  resolveAdditiveWhatsAppMediaUrls,
} from "./outbound-media-contract.js";
import type { WhatsAppQuotedMessageKey } from "./quoted-message.js";
import { markdownToWhatsAppChunks, resolveJidToE164, toWhatsappJid } from "./targets-runtime.js";

type PreparedWhatsAppOutboundMedia = Awaited<ReturnType<typeof prepareWhatsAppOutboundMedia>>;

const OUTBOUND_LISTENER_WAIT_MS = 10_000;
const OUTBOUND_LISTENER_POLL_MS = 100;

async function requireOutboundActiveWebListener(params: {
  cfg: OpenClawConfig;
  accountId?: string;
  waitForReconnect?: boolean;
}): Promise<{
  accountId: string;
  listener: ActiveWebListener;
}> {
  const resolvedAccountId = params.accountId?.trim() || resolveDefaultWhatsAppAccountId(params.cfg);
  const deadline = Date.now() + (params.waitForReconnect === false ? 0 : OUTBOUND_LISTENER_WAIT_MS);
  for (;;) {
    const controller = getWhatsAppConnectionController(resolvedAccountId);
    const listener = controller?.getActiveListener() ?? null;
    if (listener) {
      return { accountId: resolvedAccountId, listener };
    }
    // A registered controller without a listener is reconnecting; no controller means never started.
    if (!controller) {
      const cause = new Error(
        `No active WhatsApp Web listener (account: ${resolvedAccountId}). Start the gateway, then link WhatsApp with: ${formatCliCommand(`openclaw channels login --channel whatsapp --account ${resolvedAccountId}`)}.`,
      );
      throw new PlatformMessageNotDispatchedError(cause.message, { cause });
    }
    if (Date.now() >= deadline) {
      const cause = new Error(
        `No active WhatsApp Web listener (account: ${resolvedAccountId}). The connection is reconnecting and did not become ready within ${OUTBOUND_LISTENER_WAIT_MS / 1000}s; retry the send.`,
      );
      throw new PlatformMessageNotDispatchedError(cause.message, { cause });
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, OUTBOUND_LISTENER_POLL_MS);
    });
  }
}

async function resolveSentChatJid(
  result: WhatsAppSendResult,
  fallbackJid: string,
  account: ResolvedWhatsAppAccount,
): Promise<string> {
  const jid = result.keys.find((key) => key.remoteJid?.trim())?.remoteJid?.trim() ?? fallbackJid;
  if (!/(@lid|@hosted\.lid)$/.test(jid)) {
    return jid;
  }
  // Source replies use the phone identity; an unmapped delivery must keep its actual recipient.
  const phone = await resolveJidToE164(jid, {
    authDir: account.authDir,
    logMissing: false,
    lidLookup: getWhatsAppConnectionController(account.accountId)?.getCurrentSock()
      ?.signalRepository.lidMapping,
  });
  return phone ? toWhatsappJid(phone) : jid;
}

export async function sendMessageWhatsApp(
  to: string,
  body: string,
  options: {
    verbose: boolean;
    cfg: OpenClawConfig;
    mediaUrl?: string;
    mediaUrls?: readonly string[];
    fileName?: string;
    contentType?: string;
    mediaAccess?: OutboundMediaAccess;
    mediaLocalRoots?: readonly string[];
    mediaReadFile?: (filePath: string) => Promise<Buffer>;
    mediaPayload?: {
      buffer: Buffer;
      contentType?: string;
      kind?: PreparedWhatsAppOutboundMedia["kind"];
      fileName?: string;
    };
    gifPlayback?: boolean;
    audioAsVoice?: boolean;
    forceDocument?: boolean;
    accountId?: string;
    quotedMessageKey?: WhatsAppQuotedMessageKey;
    preserveLeadingWhitespace?: boolean;
    /** Report each accepted internal platform send before the next fallible send. */
    onDeliveryResult?: (result: {
      messageId: string;
      toJid: string;
      receipt?: MessageReceipt;
    }) => Promise<void> | void;
  } & Pick<
    ChannelOutboundContext,
    "replyToIdSource" | "replyToMode" | "formatting" | "onPlatformSendDispatch"
  >,
): Promise<{ messageId: string; toJid: string }> {
  return await withWhatsAppLogicalDeliveryActivity(async () => {
    let text = options.preserveLeadingWhitespace ? body : normalizeWhatsAppPayloadText(body);
    const jid = toWhatsappJid(to);
    const mediaUrls = resolveAdditiveWhatsAppMediaUrls(options);
    const mediaPayload = options.mediaPayload;
    const primaryMediaUrl = mediaUrls[0] ?? mediaPayload?.fileName;
    const hasMedia = Boolean(mediaPayload || primaryMediaUrl);
    if (!text && !hasMedia) {
      return { messageId: "", toJid: jid };
    }
    const cfg = requireRuntimeConfig(options.cfg, "WhatsApp send");
    const { listener: active, accountId: resolvedAccountId } =
      await requireOutboundActiveWebListener({
        cfg,
        accountId: options.accountId,
      });
    const account = resolveWhatsAppAccount({
      cfg,
      accountId: resolvedAccountId,
    });
    const tableMode = resolveMarkdownTableMode({
      cfg,
      channel: "whatsapp",
      accountId: resolvedAccountId,
    });
    const requestedLimit = options.formatting?.textLimit ?? Infinity;
    const textLimit = Math.min(
      requestedLimit > 0 ? requestedLimit : Infinity,
      resolveTextChunkLimit(cfg, "whatsapp", resolvedAccountId, { fallbackLimit: 4_000 }),
      4_096,
    );
    const textChunks = markdownToWhatsAppChunks(
      text,
      textLimit,
      tableMode,
      options.formatting?.chunkMode ?? resolveChunkMode(cfg, "whatsapp", resolvedAccountId),
    );
    text = textChunks.shift() ?? text;
    if (!text && !hasMedia) {
      return { messageId: "", toJid: jid };
    }
    const logger = getChildLogger({
      module: "web-outbound",
      to,
    });
    const acceptedResults: WhatsAppSendResult[] = [];
    try {
      let mediaBuffer: Buffer | undefined;
      let mediaType: string | undefined;
      let documentFileName: string | undefined;
      let visibleTextAfterVoice: string | undefined;
      let forceDocumentDelivery = false;
      let media: PreparedWhatsAppOutboundMedia | undefined;
      if (mediaPayload) {
        media = await prepareWhatsAppOutboundMedia(mediaPayload, primaryMediaUrl);
      } else if (primaryMediaUrl) {
        // Injected readers must carry an explicit local-root boundary. The shared loader enforces
        // that contract; never restore the former implicit `localRoots: "any"` widening here.
        const loadedMedia = await loadOutboundMediaFromUrl(primaryMediaUrl, {
          maxBytes: resolveWhatsAppMediaMaxBytes(account),
          optimizeImages: options.forceDocument ? false : undefined,
          mediaAccess: options.mediaAccess,
          mediaLocalRoots: options.mediaLocalRoots,
          mediaReadFile: options.mediaReadFile,
        });
        // An explicit upload MIME supersedes the loader's inferred kind; preserving a stale
        // document guess would incorrectly send native images and videos as documents.
        const mediaWithRequestedType = options.contentType
          ? { ...loadedMedia, contentType: options.contentType, kind: undefined }
          : loadedMedia;
        media = await prepareWhatsAppOutboundMedia(
          options.fileName
            ? { ...mediaWithRequestedType, fileName: options.fileName }
            : mediaWithRequestedType,
          primaryMediaUrl,
        );
      }
      if (media) {
        mediaBuffer = media.buffer;
        mediaType = media.mimetype;
        forceDocumentDelivery =
          Boolean(options.forceDocument && (media.kind === "image" || media.kind === "video")) ||
          (media.kind === "document" &&
            (media.mimetype.startsWith("image/") || media.mimetype.startsWith("video/")));
        documentFileName = media.kind === "document" ? media.fileName : undefined;
        if (media.kind === "audio" && text) {
          visibleTextAfterVoice = text;
          text = "";
        }
        if (forceDocumentDelivery) {
          documentFileName ??= resolveWhatsAppDocumentFileName({
            fileName: media.fileName,
            mimetype: media.mimetype,
          });
        }
      }
      if (!isWhatsAppNewsletterJid(jid)) {
        await active.assertSendReady?.(to);
        try {
          await active.sendComposingTo(to);
        } catch (err) {
          // Typing is optional; a failed chatstate update must not block the actual message.
          logger.warn(
            { err: String(err), jid },
            "failed to send composing presence; continuing message delivery",
          );
        }
      }
      const hasExplicitAccountId = Boolean(options.accountId?.trim());
      const accountId = hasExplicitAccountId ? resolvedAccountId : undefined;
      const trailingTextChunks = [visibleTextAfterVoice, ...textChunks].filter(
        (chunk): chunk is string => Boolean(chunk),
      );
      const reportProgress = trailingTextChunks.length > 0 ? options.onDeliveryResult : undefined;
      const sendOptions: ActiveWebSendOptions | undefined =
        options.gifPlayback || forceDocumentDelivery || accountId || documentFileName
          ? {
              ...(options.gifPlayback ? { gifPlayback: true } : {}),
              ...(forceDocumentDelivery ? { asDocument: true } : {}),
              ...(documentFileName ? { fileName: documentFileName } : {}),
              accountId,
            }
          : undefined;
      const quotedMessageKey = account.replyToMode === "off" ? undefined : options.quotedMessageKey;
      const quotedSendOptions = quotedMessageKey
        ? { ...sendOptions, quotedMessageKey }
        : sendOptions;
      const nextReplyToId = createReplyToFanout({
        replyToId: quotedMessageKey?.id,
        replyToIdSource: options.replyToIdSource,
        replyToMode: options.replyToMode,
      });
      const sendPart = async (part: string, buffer?: Buffer, mime?: string) => {
        // This owner chunks rendered Markdown; keep each native send behind the
        // durable dispatch fence and record its actual quote before reporting progress.
        await options.onPlatformSendDispatch?.();
        const replyToId = nextReplyToId();
        const partOptions = replyToId ? quotedSendOptions : sendOptions;
        const accepted = requireWhatsAppAcceptedSendResult(
          partOptions
            ? await active.sendMessage(to, part, buffer, mime, partOptions)
            : await active.sendMessage(to, part, buffer, mime),
        );
        acceptedResults.push(accepted);
        const result = {
          messageId: accepted.messageId,
          toJid: await resolveSentChatJid(accepted, jid, account),
        };
        return {
          ...result,
          ...(reportProgress
            ? {
                receipt: createMessageReceiptFromOutboundResults({
                  results: [{ channel: "whatsapp", ...result }],
                  kind: buffer ? "media" : "text",
                  replyToId,
                }),
              }
            : {}),
        };
      };
      const result = await sendPart(text, mediaBuffer, mediaType);
      // Persist each accepted part before the next fallible send so recovery
      // cannot replay already-delivered media or text chunks.
      await reportProgress?.(result);
      for (const trailingText of trailingTextChunks) {
        const trailingResult = await sendPart(trailingText);
        await reportProgress?.(trailingResult);
      }
      return { messageId: result.messageId, toJid: result.toJid };
    } catch (err) {
      logger.error({ err: String(err), to, hasMedia }, "failed to send via web session");
      const firstAccepted = acceptedResults[0];
      throw mergeWhatsAppAcceptedSendError({
        error: err,
        kind: firstAccepted?.kind ?? (hasMedia ? "media" : "text"),
        results: acceptedResults,
      });
    }
  });
}

export async function sendTypingWhatsApp(
  to: string,
  options: {
    cfg: OpenClawConfig;
    accountId?: string;
  },
): Promise<void> {
  const cfg = requireRuntimeConfig(options.cfg, "WhatsApp typing send");
  const { listener: active } = await requireOutboundActiveWebListener({
    cfg,
    accountId: options.accountId,
    waitForReconnect: false,
  });
  if (!isWhatsAppNewsletterJid(toWhatsappJid(to))) {
    await active.assertSendReady?.(to);
    await active.sendComposingTo(to);
  }
}

export async function sendReactionWhatsApp(
  chatJid: string,
  messageId: string,
  emoji: string,
  options: {
    verbose: boolean;
    fromMe?: boolean;
    participant?: string;
    accountId?: string;
    cfg: OpenClawConfig;
  },
): Promise<void> {
  const cfg = requireRuntimeConfig(options.cfg, "WhatsApp reaction");
  const { listener: active } = await requireOutboundActiveWebListener({
    cfg,
    accountId: options.accountId,
  });
  await active.sendReaction(
    chatJid,
    messageId,
    emoji,
    options.fromMe ?? false,
    options.participant,
  );
}

/**
 * Edit a message the account authored. Only `fromMe` messages are editable, so
 * the key is always built with `fromMe: true`; a foreign message id can never
 * match. WhatsApp also expires editability after a short window.
 */
export async function editMessageWhatsApp(
  chatJid: string,
  messageId: string,
  text: string,
  options: {
    verbose: boolean;
    participant?: string;
    accountId?: string;
    cfg: OpenClawConfig;
  },
): Promise<void> {
  const cfg = requireRuntimeConfig(options.cfg, "WhatsApp message edit");
  const { listener: active } = await requireOutboundActiveWebListener({
    cfg,
    accountId: options.accountId,
  });
  const editMessage = active.editMessage;
  if (!editMessage) {
    throw new PlatformMessageNotDispatchedError(
      "The active WhatsApp listener does not support editing messages.",
      { cause: undefined, retryable: false },
    );
  }
  try {
    await editMessage(chatJid, messageId, text, true, options.participant);
  } catch (error) {
    throw new Error(
      "WhatsApp could not edit the message. Only the bot's own messages can be edited, and WhatsApp limits how long a sent message stays editable.",
      { cause: error },
    );
  }
}

/** Revoke a message the account authored (same `fromMe: true` guarantee as edits). */
export async function deleteMessageWhatsApp(
  chatJid: string,
  messageId: string,
  options: {
    verbose: boolean;
    participant?: string;
    accountId?: string;
    cfg: OpenClawConfig;
  },
): Promise<void> {
  const cfg = requireRuntimeConfig(options.cfg, "WhatsApp message delete");
  const { listener: active } = await requireOutboundActiveWebListener({
    cfg,
    accountId: options.accountId,
  });
  const deleteMessage = active.deleteMessage;
  if (!deleteMessage) {
    throw new PlatformMessageNotDispatchedError(
      "The active WhatsApp listener does not support deleting messages.",
      { cause: undefined, retryable: false },
    );
  }
  try {
    await deleteMessage(chatJid, messageId, true, options.participant);
  } catch (error) {
    throw new Error(
      "WhatsApp could not delete the message. Only the bot's own messages can be deleted, and WhatsApp limits how long a sent message stays revocable.",
      { cause: error },
    );
  }
}

export async function sendPollWhatsApp(
  to: string,
  poll: PollInput,
  options: { verbose: boolean; accountId?: string; cfg: OpenClawConfig },
): Promise<{ messageId: string; toJid: string }> {
  const cfg = requireRuntimeConfig(options.cfg, "WhatsApp poll");
  const { listener: active, accountId } = await requireOutboundActiveWebListener({
    cfg,
    accountId: options.accountId,
  });
  const jid = toWhatsappJid(to);
  const normalized = normalizePollInput(poll, { maxOptions: 12 });
  if (!isWhatsAppNewsletterJid(jid)) {
    await active.assertSendReady?.(to);
  }
  const result = requireWhatsAppAcceptedSendResult(await active.sendPoll(to, normalized));
  return {
    messageId: result.messageId,
    toJid: await resolveSentChatJid(result, jid, resolveWhatsAppAccount({ cfg, accountId })),
  };
}
