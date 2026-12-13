import type {
  SessionsGoalClearParams,
  SessionsGoalUpdateParams,
} from "../../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import {
  matchSlashCommandToken,
  splitCommandAction,
} from "../../../../src/auto-reply/reply/commands-slash-parse.js";
import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { GatewaySessionRow, SessionGoal } from "../../api/types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import type {
  ChatGoalActionHandler,
  ChatGoalDraft,
  ChatGoalMutationAction,
  ChatGoalPending,
} from "../../lib/chat/chat-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isSessionsGoalClearParams,
  isSessionsGoalUpdateParams,
} from "../../lib/protocol-validators.generated/session-input.js";
import {
  scopedAgentIdForSession,
  scopedAgentListParamsForSession,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { isInitialChatHistoryUnavailable, setChatError } from "./chat-history-state.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import type { ChatHost, ChatSendSubmitOptions } from "./chat-send-contract.ts";
import { chatSendHoldReason } from "./chat-send-support.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

registerChatSessionEnglish();

registerChatGoalsEnglish();

type ChatGoalHost = ChatHost & {
  handleSendChat: (
    messageOverride?: string,
    options?: ChatSendSubmitOptions,
    submissionAction?: Event,
  ) => Promise<boolean | void>;
};

export type GoalParams = SessionsGoalUpdateParams | SessionsGoalClearParams;

class GoalOperationOwner {
  private readonly pending = new Map<string, ChatGoalPending>();
  private readonly listeners = createChangeListeners();
  private startedExecution?: {
    goalId: string;
    runId: string;
    isCurrent: () => boolean;
  };

  recordStartedExecution(goalId: string, runId: string, isCurrent: () => boolean): void {
    // Retain only the latest accepted run, not another run lifecycle or durable store.
    this.startedExecution = { goalId, runId, isCurrent };
    this.publish();
  }

  confirmedRunId(goalId: string, currentRunId: string | null | undefined): string | undefined {
    const execution = this.startedExecution;
    return execution?.goalId === goalId && execution.runId === currentRunId && execution.isCurrent()
      ? execution.runId
      : undefined;
  }

  readonly subscribe = this.listeners.subscribe;

  get(signature: string): ChatGoalPending | undefined {
    return this.pending.get(signature);
  }

  set(signature: string, pending: ChatGoalPending): void {
    this.pending.set(signature, pending);
    this.publish();
  }

  delete(signature: string): void {
    if (this.pending.delete(signature)) {
      this.publish();
    }
  }

  private readonly publish = this.listeners.publish;
}

const goalOperations = new WeakMap<ChatHost, GoalOperationOwner>();

export function chatGoalOperations(host: ChatHost): GoalOperationOwner {
  let owner = goalOperations.get(host);
  if (!owner) {
    owner = new GoalOperationOwner();
    goalOperations.set(host, owner);
  }
  return owner;
}

type ChatGoalPresentation = {
  value: SessionGoal;
  executionConfirmed: boolean;
  confirmedRunId?: string;
};

/** Receipt confirmation changes the label, never the presence of an existing Goal. */
export function chatGoalPresentation(
  host: ChatHost,
  goal: SessionGoal | undefined,
): ChatGoalPresentation | undefined {
  if (!goal) {
    return undefined;
  }
  const confirmedRunId =
    goal.status === "active"
      ? goalOperations.get(host)?.confirmedRunId(goal.id, host.chatRunId)
      : undefined;
  return { value: goal, executionConfirmed: confirmedRunId !== undefined, confirmedRunId };
}

export function rejectGoalOperation(host: ChatHost, message: string): false {
  setChatError(host, message);
  return false;
}

function goalOperationTarget(host: ChatHost) {
  const sessionKey = host.sessionKey;
  const agentId = scopedAgentIdForSession(host, sessionKey);
  const sessionId = host.currentSessionId ?? undefined;
  return {
    sessionKey,
    agentId,
    sessionId,
    signature: JSON.stringify([sessionKey, agentId, sessionId]),
    operations: chatGoalOperations(host),
  };
}

export function chatGoalPending(host: ChatHost): ChatGoalPending | undefined {
  const { operations, signature } = goalOperationTarget(host);
  return operations.get(signature);
}

const GOAL_CREATION_ACTIONS = ["start", "set", "create"];
const GOAL_MANAGEMENT_ACTIONS = [
  "status",
  "edit",
  "pause",
  "resume",
  "complete",
  "done",
  "block",
  "blocked",
  "clear",
];

/** Keep command completion until the draft unambiguously names an objective. */
export function isChatGoalCreationDraft(message: string): boolean {
  const match = /^\s*\/goal\s+(\S+)([\s\S]*)$/iu.exec(message);
  if (!match?.[1]) {
    return false;
  }
  const action = match[1].toLowerCase();
  if (GOAL_MANAGEMENT_ACTIONS.includes(action)) {
    return false;
  }
  if (GOAL_CREATION_ACTIONS.includes(action)) {
    return Boolean(match[2]);
  }
  return (
    Boolean(match[2]) ||
    ![...GOAL_CREATION_ACTIONS, ...GOAL_MANAGEMENT_ACTIONS].some((known) =>
      known.startsWith(action),
    )
  );
}

/** Only creation syntax is intercepted; explicit management commands keep their normal path. */
export function chatGoalCreationObjective(message: string): string | undefined {
  const args = matchSlashCommandToken(message, "/goal");
  if (!args) {
    return undefined;
  }
  const parsed = splitCommandAction(args);
  if (GOAL_CREATION_ACTIONS.includes(parsed.action)) {
    return parsed.args || undefined;
  }
  if (GOAL_MANAGEMENT_ACTIONS.includes(parsed.action)) {
    return undefined;
  }
  return args;
}

export function bindChatGoalActions(
  host: ChatHost,
  goal: SessionGoal | null | undefined,
  isCurrentAgent: () => boolean,
): ChatGoalActionHandler {
  const { sessionKey, currentSessionId } = host;
  const expectedResumeStatus = goal?.status;
  const presentedId = goal?.id;
  return (goalId, action, note) => {
    if (
      isCurrentAgent() &&
      host.sessionKey === sessionKey &&
      host.currentSessionId === currentSessionId &&
      presentedId === goalId
    ) {
      void mutateChatGoal(host, {
        goalId,
        expectedResumeStatus,
        ...(action === "resume" ? { action, note } : { action }),
      });
    }
  };
}

export function currentChatGoalSession(host: ChatHost) {
  return host.sessionsResult?.sessions.find(
    (row) =>
      row.sessionId === host.currentSessionId &&
      visibleSessionMatches(host, row.key, row.agentId ?? host.sessionsResultAgentId ?? undefined),
  );
}

export function chatGoalResumeBusy(host: ChatHost, row: GatewaySessionRow | undefined): boolean {
  if (isChatBusy(host)) {
    return true;
  }
  if (row?.goal?.status !== "active") {
    return hasDirectSessionRun(host);
  }

  const pending = getChatPendingInputs(host);
  // A stored "running" status can outlive the run; require an explicit live idle observation.
  return Boolean(
    !host.connected ||
    !host.currentSessionId ||
    row.sessionId !== host.currentSessionId ||
    row.hasActiveRun !== false ||
    row.activeRunIds?.length !== 0 ||
    row.status === "queued" ||
    row.hasActiveSubagentRun ||
    row.backgroundProcessCount ||
    row.swarm?.otherActiveGroups ||
    row.swarm?.groups.some((group) => group.queued || group.running) ||
    host.chatQueue.length ||
    pending?.queuedCount ||
    pending?.queuedInputs.length ||
    host.gatewayWorkPaused,
  );
}

/** New goals, including successors to completed goals, use ordinary send/admission. */
export async function replaceExistingChatGoal(
  host: ChatHost,
  objective: string,
): Promise<boolean | { id: string; updatedAt: number } | undefined> {
  const row = currentChatGoalSession(host);
  const goal = row?.goal;
  if (!goal) {
    return undefined;
  }
  const sessionKey = host.sessionKey;
  const sessionId = host.currentSessionId;
  const agentId = scopedAgentIdForSession(host, sessionKey);
  const connectionIsCurrent = captureChatConnectionOwner(host, false);
  const scopeIsCurrent = () =>
    connectionIsCurrent() &&
    host.currentSessionId === sessionId &&
    visibleSessionMatches(host, sessionKey, agentId);
  const capture = { goal: { ...goal }, scopeIsCurrent, sessionKey, agentId };
  try {
    const { confirmChatGoalReplacement } = await retryControlUiImport(
      () => import("./chat-goal-operations.runtime.ts"),
    );
    return await confirmChatGoalReplacement(host, objective, capture);
  } catch (error) {
    if (scopeIsCurrent()) {
      setChatError(host, formatUiError(error));
    }
    return false;
  }
}

export async function submitChatGoalDraft(
  host: ChatGoalHost,
  draft: ChatGoalDraft,
  submissionAction?: Event,
): Promise<boolean> {
  if (draft.action === "edit" && !draft.objective.trim()) {
    return false;
  }
  if (draft.sessionId && draft.sessionId !== host.currentSessionId) {
    return rejectGoalOperation(host, t("chat.goals.sessionChanged"));
  }
  if (draft.action === "edit") {
    return mutateChatGoal(host, {
      action: "edit",
      goalId: draft.goalId,
      objective: draft.objective,
    });
  }
  // Goal mode owns a literal objective; normal admission owns cleanup and recovery.
  if (host.chatMessage !== draft.objective) {
    return false;
  }
  return Boolean(
    await host.handleSendChat(
      undefined,
      {
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      },
      submissionAction,
    ),
  );
}

export async function mutateChatGoal(
  host: ChatHost,
  action: ChatGoalMutationAction & { expectedResumeStatus?: SessionGoal["status"] },
): Promise<boolean> {
  const client = host.client;
  if (!client || !host.connected) {
    return rejectGoalOperation(host, t("chat.goals.offline"));
  }
  const { sessionKey, agentId, sessionId, signature, operations } = goalOperationTarget(host);
  const rowAgentId = scopedAgentListParamsForSession(host, sessionKey).agentId;
  if (operations.get(signature)) {
    return rejectGoalOperation(host, t("chat.goals.actionPending"));
  }
  // A descriptor can expose Goal actions before history binds the session.
  if (!sessionId || isInitialChatHistoryUnavailable(host)) {
    return rejectGoalOperation(host, t("chat.thread.loading"));
  }
  const epoch = host.connectionEpoch;
  const targetIsCurrent = () =>
    host.client === client &&
    host.connected &&
    host.connectionEpoch === epoch &&
    (host.currentSessionId ?? undefined) === sessionId &&
    visibleSessionMatches(host, sessionKey, agentId);
  const note = action.action === "resume" ? action.note : undefined;
  if (action.action === "resume") {
    const row = currentChatGoalSession(host);
    const goal = row?.goal;
    const { expectedResumeStatus } = action;
    const goalChanged = row
      ? goal?.id !== action.goalId ||
        (expectedResumeStatus !== undefined && goal.status !== expectedResumeStatus)
      : expectedResumeStatus === "active";
    if (goalChanged) {
      return rejectGoalOperation(host, t("chat.goals.sessionChanged"));
    }
    if (goal?.status === "active") {
      const hold = chatSendHoldReason(host, sessionKey, false, agentId);
      if (hold) {
        return rejectGoalOperation(host, hold);
      }
    }
    if (chatGoalResumeBusy(host, row)) {
      return rejectGoalOperation(host, t("chat.goals.busy"));
    }
  }
  const identity = {
    sessionKey,
    ...(agentId ? { agentId } : {}),
    sessionId,
    goalId: action.goalId,
    operationId: generateUUID(),
    issuedAtMs: Date.now(),
  };
  const params: GoalParams =
    action.action === "clear"
      ? identity
      : action.action === "replace"
        ? {
            ...identity,
            action: "replace",
            objective: action.objective,
            expectedRunId: action.expectedRunId,
            expectedGoalUpdatedAt: action.expectedGoalUpdatedAt,
          }
        : action.action === "edit"
          ? { ...identity, action: "edit", objective: action.objective }
          : { ...identity, action: action.action, ...(note ? { note } : {}) };
  const validate =
    action.action === "clear" ? isSessionsGoalClearParams : isSessionsGoalUpdateParams;
  if (!validate(params)) {
    return rejectGoalOperation(host, t("chat.goals.invalidRequest"));
  }
  operations.set(signature, { goalId: action.goalId, action: action.action });
  setChatError(host, null);
  try {
    const { executeChatGoalOperation } = await retryControlUiImport(
      () => import("./chat-goal-operations.runtime.ts"),
    );
    return await executeChatGoalOperation(host, {
      client,
      params,
      sessionKey,
      sessionId,
      rowAgentId,
      targetIsCurrent,
      operations,
    });
  } catch (error) {
    if (targetIsCurrent()) {
      setChatError(host, `${t("chat.goals.outcomeUnknown")} ${formatUiError(error)}`);
    }
    return false;
  } finally {
    operations.delete(signature);
  }
}
