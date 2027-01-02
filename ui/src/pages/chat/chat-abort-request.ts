import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { invitedSessionAccess } from "../../app/operator-access.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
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
  chatQueue?: readonly ChatQueueItem[];
  sessionsResult?: SessionsListResult | null;
  sessionsResultAgentId?: string | null;
};

type ChatAbortIntentBase = {
  activeRunIds?: readonly string[];
  sourceClient: GatewayBrowserClient;
  recoveryScope: string;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  sessionStop?: true;
  readonly conversation: Readonly<ReturnType<typeof resolveUiConversationIdentity>>;
};

export type PendingChatAbort = ChatAbortIntentBase & {
  runId: string;
  invitedSend?: true;
};

export type ChatAbortIntent = PendingChatAbort | (ChatAbortIntentBase & { runId: null });

export type ChatAbortRequestResult =
  | { ok: true; refreshHistory: boolean; stopped: boolean; queueNotPaused?: true }
  | { ok: false; error: unknown; errorKind?: "state_contention" };

export async function requestChatAbort(
  client: GatewayBrowserClient,
  intent: { sessionKey: string; agentId?: string; userInitiated?: true } & (
    | {
        runId: string;
        sessionAbortable?: boolean;
        discardPendingInput?: true;
        pauseQueued?: boolean;
      }
    | { runId: null; pauseQueued?: boolean }
  ),
): Promise<ChatAbortRequestResult> {
  try {
    const sessionAbort =
      intent.runId === null || intent.sessionAbortable === true || intent.pauseQueued === true;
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
        ...(intent.pauseQueued ? { pauseQueued: true } : {}),
      }),
    );
    return {
      ok: true,
      refreshHistory:
        response?.aborted === false ||
        response?.status === "no-active-run" ||
        (sessionAbort && response?.abortedRunId === null),
      stopped: response?.aborted !== false && response?.status !== "no-active-run",
      ...(response?.queuePaused === false ? { queueNotPaused: true as const } : {}),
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

export function chatAbortRunIds(
  state: ChatAbortTargetState,
  activeRunIds?: readonly string[],
): readonly string[] {
  if (state.chatRunId && !activeRunIds?.includes(state.chatRunId)) {
    return [state.chatRunId, ...(activeRunIds ?? [])];
  }
  if (activeRunIds?.length) {
    return activeRunIds;
  }
  const sending = state.chatQueue?.find((item) => item.sendState === "sending" && item.sendRunId);
  return sending?.sendRunId ? [sending.sendRunId] : [];
}

export function currentChatAbortIntent(
  state: ChatAbortTargetState,
  sourceClient: GatewayBrowserClient,
  scope?: "session",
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
  const base = {
    ...target,
    ...(sessionId ? { sessionId } : {}),
    ...(scope || !runId
      ? { activeRunIds: chatAbortRunIds(state, session?.activeRunIds).slice() }
      : {}),
  };
  return runId
    ? {
        ...base,
        runId,
        ...(invitedSessionAccess(session) === "send" ? { invitedSend: true } : {}),
      }
    : { ...base, runId: null };
}
