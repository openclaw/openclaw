import type { ConnectionState, proto, WAMessage, WASocket } from "baileys";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveWhatsAppAccount } from "../accounts.js";
import { readWebSelfIdentityForDecision, WhatsAppAuthUnstableError } from "../auth-store.js";
import { getWhatsAppConnectionController } from "../connection-controller-runtime-context.js";
import { identitiesOverlap, type WhatsAppSelfIdentity } from "../identity.js";
import { cacheInboundMessageMeta } from "../quoted-message.js";
import { getStatusCode } from "../session.js";
import {
  createWhatsAppSocketOperationTimeoutAdapter,
  resolveWhatsAppSocketOperationTimeoutMs,
  withWhatsAppSocketOperationTimeout,
  type WhatsAppSocketTimingOptions,
} from "../socket-timing.js";
import { resolveEquivalentWhatsAppDirectChatJids, resolveJidToE164 } from "../targets-runtime.js";
import {
  rememberWhatsAppBaileysCacheEntry,
  type WhatsAppBaileysMessageCache,
} from "./baileys-cache.js";
import { recordFeedbackTarget, rememberRecentOutboundMessage } from "./dedupe.js";
import type { WhatsAppReadReceiptTarget } from "./durable-receive.js";
import { extractText } from "./extract.js";
import {
  attachEmitterListener,
  closeInboundMonitorSocket,
  type WhatsAppSocketListen,
} from "./lifecycle.js";
import { DisconnectReason } from "./runtime-api.js";
import { createWhatsAppSocketSender, type SocketSendOptions } from "./socket-send.js";
import type { WebListenerCloseReason } from "./types.js";

const LOGGED_OUT_STATUS = DisconnectReason.loggedOut;
const BAILEYS_MESSAGE_TTL_MS = 10 * 60 * 1000;

type SocketSessionOptions = SocketSendOptions & {
  cfg: OpenClawConfig;
  loadConfig?: () => OpenClawConfig;
  sock: WASocket;
  accountId: string;
  selfChatMode?: boolean;
  socketTiming: Required<WhatsAppSocketTimingOptions>;
  recentMessageKeys?: WhatsAppBaileysMessageCache;
  logConnectionError: (error: unknown) => void;
};

export async function createWhatsAppAttachedSocketSession(options: SocketSessionOptions) {
  const { sock } = options;
  const connectedAtMs = Date.now();
  const hasSyncedHistory = sock.authState.creds.accountSyncCounter > 0;
  if (options.socketRef) {
    options.socketRef.current = sock;
  }
  const sendOperationTimeoutMs = resolveWhatsAppSocketOperationTimeoutMs(
    options.socketTiming.defaultQueryTimeoutMs,
  );

  const { promise: onClose, resolve: resolveClose } = createDeferred<WebListenerCloseReason>();

  const presence = options.selfChatMode ? "unavailable" : "available";
  try {
    await createWhatsAppSocketOperationTimeoutAdapter(
      sock,
      sendOperationTimeoutMs,
    ).sendPresenceUpdate(presence);
  } catch (error) {
    options.logVerbose(`Failed to send '${presence}' presence on connect: ${String(error)}`);
  }

  const selfIdentity = await readWebSelfIdentityForDecision(options.authDir, sock.user);
  if (selfIdentity.outcome === "unstable") {
    throw new WhatsAppAuthUnstableError(
      "WhatsApp auth state is still stabilizing; retrying inbox attach.",
    );
  }
  const self: WhatsAppSelfIdentity = selfIdentity.identity;

  const getCurrentSock = (): WASocket | null => {
    if (!options.socketRef) {
      return sock;
    }
    if (options.socketRef.current) {
      return options.socketRef.current;
    }
    if (!self.e164 && !self.jid && !self.lid) {
      return null;
    }
    const successor = getWhatsAppConnectionController(options.accountId);
    if (!successor) {
      return null;
    }
    const successorIdentity = successor.getSelfIdentity();
    if (!successorIdentity || !identitiesOverlap(self, successorIdentity)) {
      return null;
    }
    return successor.getCurrentSock();
  };

  const lidLookup = sock.signalRepository?.lidMapping;
  const resolveInboundJid = async (jid: string | null | undefined): Promise<string | null> =>
    resolveJidToE164(jid, { authDir: options.authDir, lidLookup });
  const resolveReactionTargetJids = async (jid: string): Promise<string[]> =>
    resolveEquivalentWhatsAppDirectChatJids(jid, { authDir: options.authDir, lidLookup });

  const rememberBaileysMessage = (
    remoteJid: string | null | undefined,
    messageId: string | null | undefined,
    message: proto.IMessage | null | undefined,
  ) => {
    if (!options.recentMessageKeys || !remoteJid || !messageId || !message) {
      return;
    }
    rememberWhatsAppBaileysCacheEntry(
      options.recentMessageKeys,
      `${remoteJid}:${messageId}`,
      message,
      BAILEYS_MESSAGE_TTL_MS,
    );
  };

  const rememberOutboundMessage = async (
    remoteJid: string,
    result: WAMessage | undefined,
    trackFeedback = false,
  ) => {
    const messageId = result?.key?.id;
    if (!messageId) {
      return;
    }
    rememberRecentOutboundMessage({
      accountId: options.accountId,
      remoteJid,
      messageId,
    });
    const message = result?.message;
    rememberBaileysMessage(remoteJid, messageId, message);
    cacheInboundMessageMeta(options.accountId, remoteJid, messageId, {
      fromMe: true,
      body: extractText(message ?? undefined),
    });
    if (trackFeedback) {
      try {
        const accountId = options.accountId;
        const cfg = options.loadConfig?.() ?? options.cfg;
        if (resolveWhatsAppAccount({ cfg, accountId }).reactionNotifications === "own") {
          await recordFeedbackTarget({
            accountId,
            remoteJid,
            messageId,
            self: self.e164 ?? self.lid ?? "",
          });
        }
      } catch {
        options.logVerbose("Skipped WhatsApp feedback tracking");
      }
    }
  };

  const sender = createWhatsAppSocketSender(options, {
    getCurrentSock,
    rememberOutboundMessage,
    sendOperationTimeoutMs,
  });

  const markRead = async (target: WhatsAppReadReceiptTarget) => {
    const { id, remoteJid, participant } = target;
    await withWhatsAppSocketOperationTimeout(
      "readMessages",
      (getCurrentSock() ?? sock).readMessages([{ remoteJid, id, participant, fromMe: false }]),
      sendOperationTimeoutMs,
    );
  };

  const attachSockListener: WhatsAppSocketListen = (event, listener) =>
    attachEmitterListener(sock.ev, event, listener);

  const handleConnectionUpdate = (update: Partial<ConnectionState>) => {
    try {
      if ("reachoutTimeLock" in update) {
        sender.rememberReachoutTimeLock(update.reachoutTimeLock);
      }
      if (update.connection === "close") {
        if (options.socketRef?.current === sock) {
          options.socketRef.current = null;
        }
        const status = getStatusCode(update.lastDisconnect?.error);
        resolveClose({
          status,
          isLoggedOut: status === LOGGED_OUT_STATUS,
          error: update.lastDisconnect?.error,
        });
      }
    } catch (error) {
      options.logConnectionError(error);
      resolveClose({ status: undefined, isLoggedOut: false, error });
    }
  };

  let detachConnectionUpdate: (() => void) | undefined;
  const start = () => {
    detachConnectionUpdate ??= attachSockListener("connection.update", handleConnectionUpdate);
  };
  const stop = () => {
    detachConnectionUpdate?.();
    detachConnectionUpdate = undefined;
  };
  const closeSocket = () => {
    try {
      closeInboundMonitorSocket(sock);
    } catch (error) {
      options.logVerbose(`Socket close failed: ${String(error)}`);
    }
  };

  return {
    connectedAtMs,
    hasSyncedHistory,
    self,
    onClose,
    signalClose: (reason?: WebListenerCloseReason) => {
      resolveClose(reason ?? { status: undefined, isLoggedOut: false, error: "closed" });
    },
    start,
    stop,
    closeSocket,
    listen: attachSockListener,
    getCurrentSock,
    resolveInboundJid,
    resolveReactionTargetJids,
    rememberBaileysMessage,
    assertCanSendToJid: sender.assertCanSendToJid,
    assertSendReady: sender.assertSendReady,
    sendTrackedMessage: sender.sendTrackedMessage,
    socketOperations: sender.socketOperations,
    markRead,
  } as const;
}

export type WhatsAppAttachedSocketSession = Awaited<
  ReturnType<typeof createWhatsAppAttachedSocketSession>
>;
