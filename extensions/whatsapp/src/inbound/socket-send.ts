import { generateMessageIDV2 } from "baileys";
import type {
  AnyMessageContent,
  MiscMessageGenerationOptions,
  ReachoutTimelockState,
  WAMessage,
  WASocket,
} from "baileys";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import { isWhatsAppNewsletterJid } from "../normalize-target.js";
import {
  DEFAULT_RECONNECT_POLICY,
  computeBackoff,
  sleepWithAbort,
  type ReconnectPolicy,
} from "../reconnect.js";
import { formatError } from "../session.js";
import {
  createWhatsAppSocketOperationTimeoutAdapter,
  isWhatsAppSocketOperationTimeoutError,
  type WhatsAppSocketOperationAdapter,
} from "../socket-timing.js";
import { toWhatsappJid, toWhatsappJidWithLid } from "../targets-runtime.js";

const RECONNECT_IN_PROGRESS_ERROR = "no active socket - reconnection in progress";

export type SocketSendOptions = {
  socketRef?: { current: WASocket | null };
  authDir: string;
  shouldRetryDisconnect?: () => boolean;
  disconnectRetryPolicy?: ReconnectPolicy;
  disconnectRetryAbortSignal?: AbortSignal;
  logVerbose: (message: string) => void;
};

function disconnectedBeforeSend() {
  const cause = new Error(RECONNECT_IN_PROGRESS_ERROR);
  return new PlatformMessageNotDispatchedError(cause.message, {
    cause,
    retryable: "when_connected",
  });
}

function isDirectUserJid(jid: string): boolean {
  return /^(\d+)(?::\d+)?@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid)$/i.test(jid.trim());
}

function getActiveReachoutTimelock(
  state: ReachoutTimelockState | undefined,
): ReachoutTimelockState | undefined {
  if (state?.isActive !== true) {
    return undefined;
  }
  const endsAt = state.timeEnforcementEnds?.getTime();
  return endsAt === undefined || !Number.isFinite(endsAt) || endsAt > Date.now()
    ? state
    : undefined;
}

function formatReachoutTimelockError(state: ReachoutTimelockState): string {
  const details = [
    state.enforcementType ? `type=${state.enforcementType}` : undefined,
    state.timeEnforcementEnds instanceof Date &&
    Number.isFinite(state.timeEnforcementEnds.getTime())
      ? `until=${state.timeEnforcementEnds.toISOString()}`
      : undefined,
  ].filter(Boolean);
  return `WhatsApp reachout timelock is active; direct messages are temporarily blocked${details.length ? ` (${details.join(", ")})` : ""}`;
}

function isRetryableSendDisconnectError(error: unknown): boolean {
  if (isWhatsAppSocketOperationTimeoutError(error)) {
    return false;
  }
  return /closed|reset|timed\s*out|disconnect|no active socket/i.test(formatError(error));
}

const BAILEYS_MEDIA_UPLOAD_FAILED = "Media upload failed on all hosts";

function markMediaUploadNotDispatched(error: unknown, earlierSendMayHaveRelayed: boolean): unknown {
  return !earlierSendMayHaveRelayed &&
    error instanceof Error &&
    error.message === BAILEYS_MEDIA_UPLOAD_FAILED
    ? new PlatformMessageNotDispatchedError(`WhatsApp ${BAILEYS_MEDIA_UPLOAD_FAILED}`, {
        cause: error,
      })
    : error;
}

function shouldClearSocketRefAfterSendFailure(error: unknown): boolean {
  return /closed|reset|disconnect|no active socket/i.test(formatError(error));
}

export function createWhatsAppSocketSender(
  options: SocketSendOptions,
  session: {
    getCurrentSock: () => WASocket | null;
    rememberOutboundMessage: (jid: string, result: WAMessage | undefined) => void;
    sendOperationTimeoutMs: number;
  },
) {
  const { getCurrentSock, rememberOutboundMessage, sendOperationTimeoutMs } = session;
  const shouldRetryDisconnect = () => options.shouldRetryDisconnect?.() === true;
  const disconnectRetryPolicy = options.disconnectRetryPolicy ?? DEFAULT_RECONNECT_POLICY;
  const sendRetryMaxAttempts =
    disconnectRetryPolicy.maxAttempts > 0
      ? disconnectRetryPolicy.maxAttempts
      : DEFAULT_RECONNECT_POLICY.maxAttempts;

  const trackLateAcceptedSend = (jid: string, promise: Promise<WAMessage | undefined>) => {
    void promise.then(
      (result) => {
        rememberOutboundMessage(jid, result);
      },
      () => {},
    );
  };

  const currentSocketOperations = (currentSock: WASocket, send?: { mayHaveRelayed: boolean }) =>
    createWhatsAppSocketOperationTimeoutAdapter(currentSock, sendOperationTimeoutMs, {
      assertCurrent: () => {
        if (getCurrentSock() !== currentSock) {
          throw send && !send.mayHaveRelayed
            ? disconnectedBeforeSend()
            : new Error(RECONNECT_IN_PROGRESS_ERROR);
        }
        if (send) {
          send.mayHaveRelayed = true;
        }
      },
      onSendMessageTimeout: ({ jid, promise }) => trackLateAcceptedSend(jid, promise),
    });

  let reachoutTimeLock: ReachoutTimelockState | undefined;
  let reachoutTimeLockFetch: Promise<ReachoutTimelockState | undefined> | undefined;
  let verifiedSendReady: { jid: string; sock: WASocket } | undefined;

  const rememberReachoutTimeLock = (state: ReachoutTimelockState | undefined) => {
    reachoutTimeLock = state;
    verifiedSendReady = undefined;
  };

  const fetchReachoutTimeLock = async (
    currentSock: WASocket,
  ): Promise<ReachoutTimelockState | undefined> => {
    if (!reachoutTimeLockFetch) {
      reachoutTimeLockFetch = currentSock
        .fetchAccountReachoutTimelock()
        .then((state) => {
          rememberReachoutTimeLock(state);
          return state;
        })
        .catch((error: unknown) => {
          options.logVerbose(
            `Failed fetching WhatsApp reachout timelock before send: ${formatError(error)}`,
          );
          return undefined;
        })
        .finally(() => {
          reachoutTimeLockFetch = undefined;
        });
    }
    return await reachoutTimeLockFetch;
  };

  const assertCanSendToJid = async (
    jid: string,
    currentSock: WASocket,
    readinessOptions?: { rememberReady?: boolean; useVerifiedReady?: boolean },
  ) => {
    if (!isDirectUserJid(jid)) {
      return;
    }
    if (
      readinessOptions?.useVerifiedReady &&
      verifiedSendReady?.jid === jid &&
      verifiedSendReady.sock === currentSock
    ) {
      verifiedSendReady = undefined;
      return;
    }
    const state =
      getActiveReachoutTimelock(reachoutTimeLock) ?? (await fetchReachoutTimeLock(currentSock));
    const activeState = getActiveReachoutTimelock(state);
    if (activeState) {
      const error = new Error(formatReachoutTimelockError(activeState));
      throw readinessOptions?.rememberReady
        ? new PlatformMessageNotDispatchedError(error.message, { cause: error })
        : error;
    }
    if (readinessOptions?.rememberReady && state) {
      verifiedSendReady = { jid, sock: currentSock };
    }
  };

  const assertSendReady = async (to: string) => {
    const currentSock = getCurrentSock();
    if (!currentSock) {
      throw disconnectedBeforeSend();
    }
    const jid = options.authDir
      ? toWhatsappJidWithLid(to, { authDir: options.authDir })
      : toWhatsappJid(to);
    await assertCanSendToJid(jid, currentSock, { rememberReady: true });
  };

  const sendTrackedMessage = async (
    jid: string,
    content: AnyMessageContent,
    sendOptions?: MiscMessageGenerationOptions,
  ) => {
    const trackedOptions: MiscMessageGenerationOptions = {
      ...sendOptions,
      messageId: sendOptions?.messageId || generateMessageIDV2(getCurrentSock()?.user?.id),
    };
    let lastError: unknown;
    const send = { mayHaveRelayed: false };
    for (let attempt = 1; ; attempt += 1) {
      const currentSock = getCurrentSock();
      if (currentSock) {
        const earlierSendMayHaveRelayed = send.mayHaveRelayed;
        try {
          await assertCanSendToJid(jid, currentSock, { useVerifiedReady: true });
          const result = await currentSocketOperations(currentSock, send).sendMessage(
            jid,
            content,
            trackedOptions,
          );
          rememberOutboundMessage(jid, result);
          if (!("react" in content) && !isWhatsAppNewsletterJid(jid)) {
            void socketOperations.sendPresenceUpdate("paused", jid).catch(() => {});
          }
          return result;
        } catch (error) {
          if (!shouldRetryDisconnect() || !isRetryableSendDisconnectError(error)) {
            throw markMediaUploadNotDispatched(error, earlierSendMayHaveRelayed);
          }
          lastError = error;
          if (
            shouldClearSocketRefAfterSendFailure(error) &&
            options.socketRef?.current === currentSock
          ) {
            options.socketRef.current = null;
          }
        }
      } else {
        lastError ??= disconnectedBeforeSend();
        if (!shouldRetryDisconnect()) {
          throw lastError;
        }
      }

      if (attempt >= sendRetryMaxAttempts) {
        throw lastError;
      }
      const delayMs = computeBackoff(disconnectRetryPolicy, attempt);
      options.logVerbose(
        `Waiting ${delayMs}ms for WhatsApp reconnect before retrying send to ${jid}: ${formatError(lastError)}`,
      );
      try {
        await sleepWithAbort(delayMs, options.disconnectRetryAbortSignal);
      } catch {
        throw lastError;
      }
    }
  };

  const presence = new Map<string, Promise<void>>();
  const socketOperations: WhatsAppSocketOperationAdapter = {
    sendMessage: sendTrackedMessage,
    sendPresenceUpdate: async (presenceLocal, jid) => {
      const currentSock = getCurrentSock();
      if (!currentSock) {
        throw new Error(RECONNECT_IN_PROGRESS_ERROR);
      }
      if (
        jid &&
        presenceLocal === "composing" &&
        presence.has(jid) &&
        verifiedSendReady?.jid === jid &&
        verifiedSendReady.sock === currentSock
      ) {
        return undefined;
      }

      const task = async () => {
        if (
          jid &&
          presenceLocal === "composing" &&
          !(verifiedSendReady?.jid === jid && verifiedSendReady.sock === currentSock)
        ) {
          await assertCanSendToJid(jid, currentSock);
        }
        return currentSocketOperations(currentSock).sendPresenceUpdate(presenceLocal, jid);
      };
      return jid && (presenceLocal === "composing" || presenceLocal === "paused")
        ? enqueueKeyedTask({ tails: presence, key: jid, task })
        : task();
    },
  };

  return {
    rememberReachoutTimeLock,
    assertCanSendToJid,
    assertSendReady,
    sendTrackedMessage,
    socketOperations,
  };
}
