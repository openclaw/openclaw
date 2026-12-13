import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { cancelSelfSnooze } from "../../sessions/session-self-snooze.js";
import { resolveChatRunExpiresAtMs } from "../chat-abort.js";
import type { DedupeEntry } from "../server-shared.js";
import { readPreRegisteredRun, writePreRegisteredChatAbort } from "./chat-abort-authorization.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/** Bind pending reservation and acceptance updates to one captured chat-send attempt. */
export function createPendingChatSendReservationAccess(params: {
  context: GatewayRequestHandlerOptions["context"];
  client: GatewayRequestHandlerOptions["client"];
  attemptId: string;
  requestIdentity?: string;
  request: NormalizedChatSendRequest;
  session: PreparedChatSendSession;
}) {
  const { pendingChatSendKey: key, clientRunId: runId } = params.session;
  // Reservation facts stay fixed while retry and placement preparation await.
  const { now, sessionKey, backingSessionId, rawSessionKey, selectedAgent, timeoutMs } =
    params.session;
  const { turnKind } = params.request;
  const read = () =>
    readPreRegisteredRun({
      key,
      entry: params.context.dedupe.get(key),
    });
  return {
    read,
    abort: (stopReason: string) =>
      writePreRegisteredChatAbort({
        context: params.context,
        runId,
        stopReason,
        attemptId: params.attemptId,
        requestIdentity: params.requestIdentity,
      }),
    reserve: () => {
      const { context, attemptId } = params;
      context.dedupe.set(key, {
        ts: now,
        ok: true,
        requestIdentity: params.requestIdentity,
        payload: {
          runId,
          attemptId,
          status: "accepted",
          sessionKey,
          ...(backingSessionId ? { sessionId: backingSessionId } : {}),
          ...(rawSessionKey === sessionKey ? {} : { sessionKeyAliases: [rawSessionKey] }),
          ...(selectedAgent.agentId ? { agentId: selectedAgent.agentId } : {}),
          ownerConnId: normalizeOptionalString(params.client?.connId),
          ownerDeviceId: normalizeOptionalString(params.client?.connect?.device?.id),
          expiresAtMs: resolveChatRunExpiresAtMs({
            now,
            timeoutMs,
          }),
          turnKind,
        },
      });
    },
    clear: () => {
      const pending = read();
      if (
        pending?.runId === runId &&
        normalizeOptionalString(pending.payload.attemptId) === params.attemptId
      ) {
        params.context.dedupe.delete(key);
      }
    },
    markInputAccepted: (unstaged: boolean) => {
      const accepted = params.context.dedupe.get("chat:" + runId);
      if (
        accepted?.ok !== true ||
        accepted.requestIdentity !== params.requestIdentity ||
        accepted.payload !== undefined ||
        accepted.error !== undefined
      ) {
        throw new Error("Chat input acceptance marker changed before acknowledgment");
      }
      accepted.effectAccepted = true;
      // Commands without a durable input transfer custody here, rather than at append/stage.
      if (
        unstaged &&
        (!params.request.systemInputProvenance ||
          params.request.systemInputProvenance.kind === "external_user")
      ) {
        cancelSelfSnooze({
          agentId: params.session.agentId,
          sessionKey,
          storePath: params.session.storePath,
        });
      }
    },
  };
}

/** A retained request identity is not an ACK; only response-bearing rows may replay. */
export function readChatSendDedupeResponse(
  dedupe: Map<string, DedupeEntry>,
  runId: string,
): DedupeEntry | undefined {
  const entry = dedupe.get(`chat:${runId}`);
  return entry?.ok && entry.payload === undefined && entry.error === undefined ? undefined : entry;
}
