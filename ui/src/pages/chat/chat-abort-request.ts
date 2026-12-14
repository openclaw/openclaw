import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { invitedSessionAccess } from "../../app/operator-access.ts";
import {
  scopedAgentParamsForSession,
  type SessionScopeHost,
} from "../../lib/sessions/navigation.ts";
import {
  resolveUiConversationIdentity,
  uiConversationMatches,
} from "../../lib/sessions/session-key.ts";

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
  runId: string;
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

export async function requestChatAbort(
  client: GatewayBrowserClient,
  intent: { sessionKey: string; agentId?: string; userInitiated?: true } & (
    | { runId: string; sessionAbortable?: boolean; discardPendingInput?: true }
    | { runId: null }
  ),
): Promise<ChatAbortRequestResult> {
  try {
    const sessionAbort = intent.runId === null || intent.sessionAbortable === true;
    const response = asOptionalRecord(
      await client.request(sessionAbort ? "sessions.abort" : "chat.abort", {
        [sessionAbort ? "key" : "sessionKey"]: intent.sessionKey,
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
): ChatAbortIntent {
  const runId = state.chatRunId;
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
