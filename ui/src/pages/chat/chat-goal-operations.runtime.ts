import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import type {
  SessionsGoalClearParams,
  SessionsGoalMutationResult,
  SessionsGoalUpdateParams,
} from "../../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionGoal } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsOptionalEnglish } from "../../i18n/locales/en-chat-goals-optional.ts";
import type { ChatGoalMutationAction } from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isSessionsGoalClearParams,
  isSessionsGoalUpdateParams,
} from "../../lib/protocol-validators.generated/session-input.js";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  chatGoalPending,
  currentChatGoalSession,
  mutateChatGoal,
  rejectGoalOperation,
} from "./chat-goals.ts";
import { isInitialChatHistoryUnavailable, setChatError } from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatSendHoldReason } from "./chat-send-support.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

registerEnglishCatalog(registerChatGoalsOptionalEnglish);

const GOAL_REQUEST_TIMEOUT_MS = 30_000;

export async function executeChatGoalOperation(
  host: ChatHost,
  operation: {
    client: NonNullable<ChatHost["client"]>;
    action: ChatGoalMutationAction;
    identity: SessionsGoalClearParams & { sessionId: string };
    rowAgentId: string | undefined;
    targetIsCurrent: () => boolean;
  },
): Promise<boolean> {
  const { client, action, identity, rowAgentId, targetIsCurrent } = operation;
  const { sessionKey, sessionId } = identity;
  let params: SessionsGoalUpdateParams | SessionsGoalClearParams = identity;
  if (action.action === "replace") {
    params = {
      ...identity,
      action: "replace",
      objective: action.objective,
      expectedRunId: action.expectedRunId,
      expectedGoalUpdatedAt: action.expectedGoalUpdatedAt,
    };
  } else if (action.action === "edit") {
    params = { ...identity, action: "edit", objective: action.objective };
  } else if (action.action !== "clear") {
    const note = action.action === "resume" ? action.note : undefined;
    params = { ...identity, action: action.action, ...(note ? { note } : {}) };
  }
  const validate =
    action.action === "clear" ? isSessionsGoalClearParams : isSessionsGoalUpdateParams;
  if (!validate(params)) {
    return targetIsCurrent() && rejectGoalOperation(host, t("chat.goals.invalidRequest"));
  }
  const request = () =>
    client.request<SessionsGoalMutationResult>(
      "action" in params ? "sessions.goal.update" : "sessions.goal.clear",
      params,
      { timeoutMs: GOAL_REQUEST_TIMEOUT_MS },
    );
  let result: SessionsGoalMutationResult;
  try {
    try {
      result = await request();
    } catch (error) {
      const lostAck =
        error instanceof GatewayProtocolRequestTimeoutError ||
        (error instanceof GatewayRequestError && error.code === "UNAVAILABLE");
      if (!lostAck || !targetIsCurrent()) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1_000);
      });
      if (!targetIsCurrent()) {
        throw error;
      }
      result = await request();
    }
  } catch (error) {
    if (targetIsCurrent()) {
      setChatError(
        host,
        error instanceof GatewayRequestError && error.code === "INVALID_REQUEST"
          ? formatUiError(error)
          : `${t("chat.goals.outcomeUnknown")} ${formatUiError(error)}`,
      );
    }
    return false;
  }
  if (!targetIsCurrent()) {
    return true;
  }
  const row = host.sessionsResult?.sessions.find(
    (entry) =>
      areUiSessionKeysEquivalent(entry.key, sessionKey) &&
      entry.sessionId === sessionId &&
      (entry.agentId === undefined || entry.agentId === rowAgentId),
  );
  if (
    row?.goal?.id === params.goalId &&
    (!result.goal || result.goal.updatedAt >= row.goal.updatedAt)
  ) {
    if (rowAgentId) {
      host.sessions.patchRowLocal(
        row.key,
        { goal: result.goal, ...(result.goal?.status !== "active" && { goalRunState: undefined }) },
        { agentId: rowAgentId, sessionId },
      );
    }
    if (result.status === "started" && result.runId) {
      adoptStartedChatRun(host, result.runId, Date.now());
    }
  }
  return true;
}

export async function confirmChatGoalReplacement(
  host: ChatHost,
  objective: string,
  capture: {
    goal: SessionGoal;
    scopeIsCurrent: () => boolean;
    sessionKey: string;
    agentId: string | undefined;
  },
): Promise<boolean | { id: string; updatedAt: number }> {
  const { goal, scopeIsCurrent, sessionKey, agentId } = capture;
  const { id: goalId, objective: previousObjective, status, updatedAt } = goal;
  const { showConfirmDialog } = await retryControlUiImport(
    () => import("../../components/confirm-dialog.ts"),
  );
  if (!scopeIsCurrent()) {
    return false;
  }
  const unavailable = () => {
    if (!host.connected || !host.client) {
      return t("chat.goals.offline");
    }
    if (!host.currentSessionId || isInitialChatHistoryUnavailable(host)) {
      return t("chat.thread.loading");
    }
    const hold = chatSendHoldReason(host, sessionKey, false, agentId);
    if (hold) {
      return hold;
    }
    if (chatGoalPending(host)) {
      return t("chat.goals.actionPending");
    }
    const latest = currentChatGoalSession(host)?.goal;
    if (
      latest?.id !== goalId ||
      latest.objective !== previousObjective ||
      latest.status !== status ||
      latest.updatedAt !== updatedAt
    ) {
      return t("chat.goals.goalChanged");
    }
    return null;
  };
  const initialError = unavailable();
  if (initialError) {
    return rejectGoalOperation(host, initialError);
  }
  const confirmed = await showConfirmDialog({
    title: t("chat.goals.replaceTitle"),
    message: t(
      status === "complete" ? "chat.goals.replaceCompletedMessage" : "chat.goals.replaceMessage",
    ),
    details: objective,
    confirmLabel: t("chat.goals.replace"),
  });
  if (!confirmed || !scopeIsCurrent()) {
    return false;
  }
  const error = unavailable();
  if (error) {
    return rejectGoalOperation(host, error);
  }
  if (status === "complete") {
    return { id: goalId, updatedAt };
  }
  const runId = host.chatRunId ?? currentChatGoalSession(host)?.activeRunIds?.[0];
  return await mutateChatGoal(
    host,
    runId
      ? {
          action: "replace",
          goalId,
          objective,
          expectedRunId: runId,
          expectedGoalUpdatedAt: updatedAt,
        }
      : { action: "edit", goalId, objective },
  );
}
