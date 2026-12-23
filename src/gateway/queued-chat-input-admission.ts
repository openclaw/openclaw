import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { PreparedRequesterProfile } from "../auto-reply/requester-profile.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type QueuedChatInputTarget = {
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  inputId: string;
  runId: string;
  message: PersistedUserTurnMessage;
  messageJson?: string;
  requestHash: string;
};

export type QueuedChatInputAdmission = {
  target: QueuedChatInputTarget;
  requestFingerprint?: string;
  reclaimCancelledSourceTurn?: true;
  requesterProfile?: PreparedRequesterProfile;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

type SessionsSendDelivery = {
  sourceReplyDeliveryMode?: "automatic" | "message_tool_only";
  deliver?: boolean;
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
};

export function withQueuedSessionsSendDelivery(
  message: PersistedUserTurnMessage,
  delivery: SessionsSendDelivery,
  sourceAgentId: string | undefined,
  peerDelivery: boolean,
): PersistedUserTurnMessage {
  return {
    ...message,
    __openclaw: {
      ...message["__openclaw"],
      ...(sourceAgentId && !parseAgentSessionKey(message.provenance?.sourceSessionKey)
        ? { sessionsSendSourceAgentId: sourceAgentId }
        : {}),
      sessionsSendPeerDelivery: peerDelivery,
      sourceReplyDeliveryMode: delivery.sourceReplyDeliveryMode,
      chatSendDelivery: {
        deliver: delivery.deliver,
        originatingChannel: delivery.channel,
        originatingTo: delivery.to,
        originatingAccountId: delivery.accountId,
        originatingThreadId:
          delivery.threadId === undefined ? undefined : String(delivery.threadId),
      },
    },
  };
}

export function readQueuedSessionsSendDelivery(
  message: PersistedUserTurnMessage,
): SessionsSendDelivery | undefined {
  const mode = message["__openclaw"]?.sourceReplyDeliveryMode;
  if (
    message.provenance?.kind !== "inter_session" ||
    message.provenance.sourceTool !== "sessions_send" ||
    (mode !== undefined && mode !== "automatic" && mode !== "message_tool_only")
  ) {
    return undefined;
  }
  const saved = message["__openclaw"]?.chatSendDelivery;
  return {
    sourceReplyDeliveryMode: mode,
    deliver: saved?.deliver,
    channel: saved?.originatingChannel,
    to: saved?.originatingTo,
    accountId: saved?.originatingAccountId,
    threadId: saved?.originatingThreadId,
  };
}

export function readQueuedSessionsSendSource(
  message: PersistedUserTurnMessage,
): { agentId: string; sessionKey: string } | undefined {
  const provenance = message.provenance;
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return undefined;
  }
  const sessionKey = provenance.sourceSessionKey;
  const agentId =
    parseAgentSessionKey(sessionKey)?.agentId ??
    normalizeOptionalString(message["__openclaw"]?.sessionsSendSourceAgentId);
  return sessionKey && agentId ? { agentId, sessionKey } : undefined;
}

export const queuedChatInputAdmission = resolveGlobalSingleton(
  Symbol.for("openclaw.queuedChatInputAdmission"),
  () => new AsyncLocalStorage<QueuedChatInputAdmission | undefined>(),
);

export function bindQueuedChatInputAdmission<T>(run: () => T): () => T {
  const current = queuedChatInputAdmission.getStore();
  return () => queuedChatInputAdmission.run(current, run);
}

export function readQueuedChatInputAdmission(runId: string): QueuedChatInputAdmission | undefined {
  const current = queuedChatInputAdmission.getStore();
  return current?.target.runId === runId ? current : undefined;
}
