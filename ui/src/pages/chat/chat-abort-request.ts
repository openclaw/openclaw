import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { invitedSessionAccess } from "../../app/operator-access.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  scopedAgentParamsForSession,
  type SessionScopeHost,
} from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";

export type ChatAbortTargetState = SessionScopeHost & {
  sessionKey: string;
  chatRunId?: string | null;
  sessionsResult?: SessionsListResult | null;
  sessionsResultAgentId?: string | null;
};

type ChatAbortIntentBase = {
  sourceClient: GatewayBrowserClient;
  recoveryScope: string;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  readonly conversation: Readonly<ReturnType<typeof resolveUiConversationIdentity>>;
};

export type PendingChatAbort = ChatAbortIntentBase & {
  // Session-key-only stops can become stale and target a newer run after reconnect.
  // Only an exact run identity is safe to replay.
  runId: string;
  /** Keeps replay pending for a missing row, never substitutes for its current invitation. */
  invitedSend?: true;
};

export type ChatAbortIntent = PendingChatAbort | (ChatAbortIntentBase & { runId: null });

export type ChatAbortRequestResult =
  | { ok: true; noActiveRun: boolean }
  | { ok: false; error: unknown; errorKind?: "state_contention" };

export function takeStoppedReplyWarning(stops: Map<string, string>, event: unknown) {
  const payload = asOptionalRecord(event);
  if (
    payload?.state !== "error" ||
    payload.stopReason !== "aborted-partial-persistence-failed" ||
    typeof payload.runId !== "string" ||
    typeof payload.sessionKey !== "string" ||
    typeof payload.errorMessage !== "string" ||
    stops.get(payload.runId) !== payload.sessionKey
  ) {
    return undefined;
  }
  stops.delete(payload.runId);
  return payload.errorMessage;
}

export function readSubagentStop(snapshot: ApplicationGatewaySnapshot, session: GatewaySessionRow) {
  const client = snapshot.client;
  const runId =
    isSessionRunStateActive(session) && session.activeRunIds?.length === 1
      ? session.activeRunIds[0]
      : undefined;
  const access = readChatSessionActionAccess(snapshot, true, {
    session,
    sessionAbortable: true,
  }).abort;
  const stop =
    client && runId && access.allowed
      ? async (refresh: () => void, stops: Map<string, string>) => {
          stops.set(runId, session.key);
          const result = await requestChatAbort(client, {
            sessionKey: session.key,
            agentId: session.agentId,
            runId,
            sessionAbortable: true,
          });
          if (!result.ok || result.noActiveRun) {
            stops.delete(runId);
          }
          if (result.ok) {
            refresh();
          }
          return result;
        }
      : undefined;
  return { access, runId, stop };
}

export async function requestChatAbort(
  client: GatewayBrowserClient,
  intent: { sessionKey: string; agentId?: string; userInitiated?: true } & (
    | { runId: string; sessionAbortable?: boolean; discardPendingInput?: true }
    | { runId: null }
  ),
): Promise<ChatAbortRequestResult> {
  try {
    // A subagent row stops its child session on the session-owned route, keeping the exact run.
    const sessionAbort = intent.runId === null || intent.sessionAbortable === true;
    const response = asOptionalRecord(
      await client.request(sessionAbort ? "sessions.abort" : "chat.abort", {
        ...(sessionAbort ? { key: intent.sessionKey } : { sessionKey: intent.sessionKey }),
        ...(intent.agentId ? { agentId: intent.agentId } : {}),
        ...(intent.userInitiated ? { userInitiated: true } : {}),
        ...(intent.runId !== null
          ? {
              runId: intent.runId,
              ...(intent.discardPendingInput ? { discardPendingInput: true } : {}),
            }
          : {}),
      }),
    );
    return {
      ok: true,
      // Other response shapes still leave settlement to live events.
      noActiveRun: response?.aborted === false || response?.status === "no-active-run",
    };
  } catch (err) {
    return {
      ok: false,
      error: err,
      ...(err instanceof GatewayRequestError &&
      asOptionalRecord(err.details)?.errorKind === "state_contention"
        ? { errorKind: "state_contention" as const }
        : {}),
    };
  }
}

export function chatAbortTargetSession(
  host: ChatAbortTargetState,
  target: Pick<ChatAbortIntentBase, "sessionKey" | "agentId">,
) {
  return host.sessionsResult?.sessions.find((row) =>
    uiConversationMatches(
      host,
      target.sessionKey,
      row.key,
      row.agentId ?? host.sessionsResultAgentId ?? undefined,
      target.agentId,
    ),
  );
}

export function currentChatAbortIntent(
  state: ChatAbortTargetState,
  sourceClient: GatewayBrowserClient,
  scope: "run" | "session" = "run",
): ChatAbortIntent {
  const runId = scope === "run" ? (state.chatRunId ?? null) : null;
  const target = {
    sourceClient,
    recoveryScope: state.hello?.auth?.recoveryScope ?? sourceClient.recoveryScope,
    sessionKey: state.sessionKey,
    conversation: resolveUiConversationIdentity(state, state.sessionKey),
    ...scopedAgentParamsForSession(state, state.sessionKey),
  };
  const session = chatAbortTargetSession(state, target);
  const sessionId = session?.sessionId;
  const base = { ...target, ...(sessionId ? { sessionId } : {}) };
  return runId
    ? {
        ...base,
        runId,
        ...(invitedSessionAccess(session) === "send" ? { invitedSend: true } : {}),
      }
    : { ...base, runId: null };
}
