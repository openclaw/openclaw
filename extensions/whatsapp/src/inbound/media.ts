import type { Transform } from "node:stream";
import type { proto, WAMessage } from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { saveMediaStream, type SavedMedia } from "openclaw/plugin-sdk/media-store";
import { raceWithTimeout, resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { identitiesOverlap } from "../identity.js";
import { getWhatsAppChannelRuntime } from "../runtime.js";
import type { createWaSocket } from "../session.js";
import { extractContextInfo } from "./extract.js";
import { resolveInboundMediaMimetype } from "./media-mimetype.js";
import { downloadMediaMessage, normalizeMessageContent } from "./runtime-api.js";

const NON_MEDIA_URL_HOSTS = new Set(["a.whatsapp.net", "web.whatsapp.net"]);

// Ingress retires a message that is not handed off within 5 minutes, and a pending download
// keeps its start slot until it settles. Give up before that so the slot is freed; the caller
// keeps the message text and notes the missing attachment.
const INBOUND_MEDIA_DOWNLOAD_TIMEOUT_MS = 4 * 60_000;

export async function downloadInboundMedia(
  msg: proto.IWebMessageInfo,
  sock: Awaited<ReturnType<typeof createWaSocket>>,
  maxBytes = 50 * 1024 * 1024,
  normalizedMessage?: proto.IMessage,
  cfg?: OpenClawConfig,
  signal?: AbortSignal,
): Promise<{ saved: SavedMedia; mimetype?: string; fileName?: string } | undefined> {
  const message = normalizedMessage ?? normalizeMessageContent(msg.message);
  if (!message) {
    return undefined;
  }
  const mimetype = resolveInboundMediaMimetype(message);
  const fileName = message.documentMessage?.fileName ?? undefined;
  const media =
    message.imageMessage ??
    message.videoMessage ??
    message.ptvMessage ??
    message.documentMessage ??
    message.audioMessage ??
    message.stickerMessage;
  if (!media) {
    return undefined;
  }
  signal?.throwIfAborted();
  const urlHost = media.url ? URL.parse(media.url)?.hostname : undefined;
  // Baileys takes no abort signal, so the deadline ends the read by destroying its stream.
  const timeoutMs = resolveTimeoutMs(
    "plugin.whatsapp.inbound-media-download",
    INBOUND_MEDIA_DOWNLOAD_TIMEOUT_MS,
    cfg,
  );
  const timeoutError = new Error(`WhatsApp media download did not finish within ${timeoutMs}ms`);
  timeoutError.name = "TimeoutError";
  let stream: Transform | undefined;
  let stopped = false;
  const stop = (): never => {
    stopped = true;
    stream?.destroy();
    signal?.throwIfAborted();
    throw timeoutError;
  };
  return await raceWithTimeout(
    async () => {
      stream = await downloadMediaMessage(
        msg as WAMessage,
        "stream",
        urlHost && NON_MEDIA_URL_HOSTS.has(urlHost) ? { host: sock.getMediaHost() } : {},
        {
          reuploadRequest: sock.updateMediaMessage,
          logger: sock.logger,
        },
      );
      if (stopped) {
        stop();
      }
      const saved = await saveMediaStream(
        stream,
        mimetype,
        "inbound",
        maxBytes,
        fileName,
        undefined,
        {
          assertCommitAllowed: () => {
            signal?.throwIfAborted();
            if (stopped) {
              throw timeoutError;
            }
          },
        },
      );
      if (stopped) {
        try {
          await getWhatsAppChannelRuntime().media.deleteMediaBuffer(saved.id, "inbound");
        } catch {
          sock.logger.warn("Failed to discard a cancelled WhatsApp media download");
        }
      }
      return { saved, mimetype, fileName };
    },
    timeoutMs,
    stop,
    { signal, onAbort: stop },
  );
}

export async function downloadQuotedInboundMedia(
  msg: proto.IWebMessageInfo,
  sock: Awaited<ReturnType<typeof createWaSocket>>,
  maxBytes = 50 * 1024 * 1024,
  cfg?: OpenClawConfig,
  signal?: AbortSignal,
): Promise<{ saved: SavedMedia; mimetype?: string; fileName?: string } | undefined> {
  const message = normalizeMessageContent(msg.message);
  const contextInfo = extractContextInfo(message);
  if (!contextInfo?.quotedMessage) {
    return undefined;
  }
  const quotedMessage = contextInfo.quotedMessage;
  const self = sock.user;
  const quotedFromMe = identitiesOverlap(
    { jid: contextInfo.participant },
    { jid: self?.id, lid: self?.lid, e164: self?.phoneNumber },
  );
  return downloadInboundMedia(
    {
      key: {
        id: contextInfo?.stanzaId || undefined,
        remoteJid: contextInfo.remoteJid ?? msg.key?.remoteJid ?? undefined,
        participant: contextInfo?.participant ?? undefined,
        fromMe: quotedFromMe,
      },
      message: quotedMessage,
      messageTimestamp: msg.messageTimestamp,
    },
    sock,
    maxBytes,
    undefined,
    cfg,
    signal,
  );
}
