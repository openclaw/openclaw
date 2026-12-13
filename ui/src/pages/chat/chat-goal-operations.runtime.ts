import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import type { SessionsGoalMutationResult } from "../../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionGoal } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsOptionalEnglish } from "../../i18n/locales/en-chat-goals-optional.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  chatGoalOperations,
  chatGoalPending,
  currentChatGoalSession,
  mutateChatGoal,
  rejectGoalOperation,
  type GoalParams,
} from "./chat-goals.ts";
import { isInitialChatHistoryUnavailable, setChatError } from "./chat-history-state.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatSendHoldReason } from "./chat-send-support.ts";
import { adoptStartedChatRun, hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

registerEnglishCatalog(registerChatGoalsOptionalEnglish);

const GOAL_REQUEST_TIMEOUT_MS = 30_000;

/** Goal writes are idempotent by state, so one retry after a lost ACK is safe. */
export async function executeChatGoalOperation(
  host: ChatHost,
  operation: {
    client: NonNullable<ChatHost["client"]>;
    params: GoalParams;
    sessionKey: string;
    sessionId: string;
    rowAgentId: string | undefined;
    targetIsCurrent: () => boolean;
    operations: ReturnType<typeof chatGoalOperations>;
  },
): Promise<boolean> {
  const { client, params, sessionKey, sessionId, rowAgentId, targetIsCurrent } = operation;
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
  // A newer event or a replacement goal wins over a delayed mutation response.
  if (
    row?.goal?.id === params.goalId &&
    (!result.goal || result.goal.updatedAt >= row.goal.updatedAt)
  ) {
    if (rowAgentId) {
      host.sessions.patchRowLocal(
        row.key,
        { goal: result.goal },
        { agentId: rowAgentId, sessionId },
      );
    }
    if (
      result.status === "started" &&
      result.runId &&
      !isChatBusy(host) &&
      !hasDirectSessionRun(host)
    ) {
      adoptStartedChatRun(host, result.runId, Date.now());
      operation.operations.recordStartedExecution(params.goalId, result.runId, targetIsCurrent);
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
  const currentRunId = () => host.chatRunId ?? currentChatGoalSession(host)?.activeRunIds?.[0];
  const presentedRunId = currentRunId();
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
  const runId = currentRunId();
  if (runId && runId !== presentedRunId) {
    return rejectGoalOperation(host, t("chat.goals.sessionChanged"));
  }
  if (status === "complete") {
    return { id: goalId, updatedAt };
  }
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
