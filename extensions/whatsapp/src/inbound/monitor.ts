import type { WAMessageKey, WASocket } from "baileys";
import { getChildLogger } from "openclaw/plugin-sdk/logging-core";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { logWhatsAppVerbose } from "../auto-reply/loggers.js";
import { createWaSocket, waitForWaConnection } from "../session.js";
import { resolveWhatsAppSocketTiming, type WhatsAppSocketTimingOptions } from "../socket-timing.js";
import {
  readWhatsAppBaileysCacheEntry,
  type WhatsAppBaileysGroupMetadataCache,
  type WhatsAppBaileysMessageCache,
} from "./baileys-cache.js";
import {
  createWhatsAppGroupMetadataCacheOwner,
  type WhatsAppGroupMetadataCache,
} from "./group-metadata-cache.js";
import { closeInboundMonitorSocket } from "./lifecycle.js";
import { createWhatsAppMessageDeliveryCoordinator } from "./message-delivery.js";
import { createWebSendApi } from "./send-api.js";
import { createWhatsAppAttachedSocketSession } from "./socket-session.js";
import { captureStartupUpserts } from "./startup-upserts.js";

type MonitorWebInboxOptions = Omit<
  Parameters<typeof createWhatsAppMessageDeliveryCoordinator>[0],
  "sock" | "socketSession" | "groupMetadata"
> &
  Omit<
    Parameters<typeof createWhatsAppAttachedSocketSession>[0],
    "sock" | "socketTiming" | "logVerbose" | "logConnectionError"
  > & {
    socketTiming?: Required<WhatsAppSocketTimingOptions>;
    /** Shared group metadata cache used only for inbound metadata fallback after fetch failures. */
    groupMetadataCache?: WhatsAppGroupMetadataCache;
    baileysGroupMetaCache?: WhatsAppBaileysGroupMetadataCache;
  };

type AttachWebInboxToSocketOptions = MonitorWebInboxOptions & {
  socketTiming: Required<WhatsAppSocketTimingOptions>;
};

export async function attachWebInboxToSocket(
  options: AttachWebInboxToSocketOptions & {
    sock: WASocket;
  },
) {
  const inboundLogger = getChildLogger({ module: "web-inbound" });
  const inboundConsoleLog = createSubsystemLogger("gateway/channels/whatsapp").child("inbound");
  const socketSession = await createWhatsAppAttachedSocketSession({
    ...options,
    logVerbose: (message) => logWhatsAppVerbose(options.verbose, message),
    logConnectionError: (error) => {
      inboundLogger.error({ error: String(error) }, "connection.update handler error");
    },
  });
  const groupMetadata = createWhatsAppGroupMetadataCacheOwner({
    sock: options.sock,
    getCurrentSock: socketSession.getCurrentSock,
    resolveInboundJid: socketSession.resolveInboundJid,
    reconnectCache: options.groupMetadataCache,
    baileysCache: options.baileysGroupMetaCache,
    listen: socketSession.listen,
    logVerbose: (message) => logWhatsAppVerbose(options.verbose, message),
    logHydrationWarning: (error) => {
      inboundLogger.warn({ error }, "failed hydrating participating groups on connect");
      inboundConsoleLog.warn(`Failed hydrating participating groups on connect: ${error}`);
    },
  });
  const delivery = createWhatsAppMessageDeliveryCoordinator({
    ...options,
    socketSession,
    groupMetadata,
  });
  const sendApi = createWebSendApi({
    sock: socketSession.socketOperations,
    defaultAccountId: options.accountId,
    resolveOutboundMentions: ({ jid, text }) => groupMetadata.resolveOutboundMentions(jid, text),
    authDir: options.authDir,
  });

  try {
    socketSession.start();
    groupMetadata.start();
    delivery.start();
  } catch (error) {
    delivery.stopIntake();
    socketSession.stop();
    groupMetadata.close();
    try {
      await delivery.drain();
    } catch (drainError) {
      logWhatsAppVerbose(
        options.verbose,
        `Inbound startup rollback drain failed: ${String(drainError)}`,
      );
    }
    if (options.socketRef?.current === options.sock) {
      options.socketRef.current = null;
    }
    throw error;
  }

  return {
    close: async () => {
      delivery.stopIntake();
      socketSession.stop();
      groupMetadata.close();
      try {
        await delivery.drain();
      } catch (error) {
        logWhatsAppVerbose(options.verbose, `Inbound close drain failed: ${String(error)}`);
      } finally {
        socketSession.closeSocket();
      }
    },
    onClose: socketSession.onClose,
    signalClose: socketSession.signalClose,
    assertSendReady: socketSession.assertSendReady,
    sendComposingTo: sendApi.sendComposingTo,
    sendMessage: sendApi.sendMessage,
    sendPoll: sendApi.sendPoll,
    sendReaction: sendApi.sendReaction,
  } as const;
}

export async function monitorWebInbox(options: MonitorWebInboxOptions) {
  const socketTiming = options.socketTiming ?? resolveWhatsAppSocketTiming();
  const recentMessageKeys: WhatsAppBaileysMessageCache = options.recentMessageKeys ?? new Map();
  const baileysGroupMetaCache: WhatsAppBaileysGroupMetadataCache =
    options.baileysGroupMetaCache ?? new Map();

  const sock = await createWaSocket(false, options.verbose, {
    authDir: options.authDir,
    ...socketTiming,
    getMessage: async (key: WAMessageKey) =>
      key.id && key.remoteJid
        ? readWhatsAppBaileysCacheEntry(recentMessageKeys, `${key.remoteJid}:${key.id}`)
        : undefined,
    cachedGroupMetadata: async (jid: string) => {
      const meta = readWhatsAppBaileysCacheEntry(baileysGroupMetaCache, jid);
      return meta?.participants?.length ? meta : undefined;
    },
  });
  const disposeStartupUpserts = captureStartupUpserts(sock);
  try {
    await waitForWaConnection(sock, { timeoutMs: socketTiming.connectTimeoutMs });
    return await attachWebInboxToSocket({
      ...options,
      socketTiming,
      sock,
      recentMessageKeys,
      baileysGroupMetaCache,
    });
  } catch (error) {
    disposeStartupUpserts();
    if (options.socketRef?.current === sock) {
      options.socketRef.current = null;
    }
    closeInboundMonitorSocket(sock);
    throw error;
  }
}
