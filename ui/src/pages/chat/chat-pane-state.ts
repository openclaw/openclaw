import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { isChatControlCommand, isModelIndependentChatCommand } from "../../lib/chat/commands.ts";
import {
  resolveControlUiFollowUpMode,
  resolveControlUiServerQueueMode,
  type ControlUiFollowUpMode,
} from "../../lib/chat/follow-up-mode.ts";
import { currentDisplayRuntimeConfig } from "../../lib/config/config-state-model.ts";
import type {
  SessionCapability,
  SessionRowObservation,
} from "../../lib/sessions/session-capability.ts";
import { chatGoalResumeBusy } from "./chat-goals.ts";
import { getChatHistoryLoadState, isInitialChatHistoryUnavailable } from "./chat-history-state.ts";
import { getChatPendingInputs } from "./chat-pending-inputs.ts";
import { chatSendPendingReason } from "./chat-send-support.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatProps } from "./chat-view.tsx";
import { hasDirectSessionRun } from "./run-lifecycle.ts";

registerChatSessionEnglish();
registerChatComposerEnglish();

export function createSessionObservationRefresh(
  sessions: Pick<SessionCapability, "describe" | "canonicalListRevision">,
  target: { key: string; agentId: string },
  client: GatewayBrowserClient,
  current: () => boolean,
  observation: () => SessionRowObservation | null,
  retryAfterList = false,
) {
  let reading: Promise<void> | null = null;
  let pending = false;
  let failedListRevision: number | undefined;
  const refresh = () => {
    if (!current()) {
      return;
    }
    pending = true;
    const selected = observation();
    if (reading || !selected?.isCurrent()) {
      return;
    }
    pending = false;
    failedListRevision = undefined;
    const reconcile = selected.captureReconcile();
    reading = sessions
      .describe(target, { client })
      .then(({ session }) => {
        if (current()) {
          reconcile(session ?? undefined);
        }
      })
      .catch(() => {
        failedListRevision = sessions.canonicalListRevision;
      })
      .finally(() => {
        reading = null;
        if (pending) {
          refresh();
        }
      });
  };
  return {
    refresh,
    retryFailedRead: () => {
      if (
        failedListRevision !== undefined &&
        (!retryAfterList || sessions.canonicalListRevision > failedListRevision)
      ) {
        refresh();
      }
    },
  };
}

export function createChatPaneSendActions(
  state: Pick<ChatPageHost, "chatAttachments" | "chatMessage" | "handleSendChat">,
  options: {
    canSend: boolean;
    followUpMode?: ControlUiFollowUpMode;
    modelRequiredReason?: string | null;
    continueSession?: () => ReturnType<ChatProps["onSend"]>;
    addSuggestion?: () => ReturnType<ChatProps["onSend"]>;
  },
): Pick<ChatProps, "onSend" | "onPermissionRetry"> {
  return {
    onPermissionRetry:
      options.canSend && !options.continueSession && !options.addSuggestion
        ? (message) => void state.handleSendChat(message)
        : undefined,
    onSend: (followUpModeOverride, submissionAction) => {
      if (
        !options.canSend ||
        (options.modelRequiredReason &&
          (state.chatAttachments.length > 0 || !isModelIndependentChatCommand(state.chatMessage)))
      ) {
        return;
      }
      if (options.continueSession) {
        return options.continueSession();
      }
      if (options.addSuggestion) {
        return options.addSuggestion();
      }
      const followUpMode = followUpModeOverride ?? options.followUpMode;
      return state.handleSendChat(
        undefined,
        followUpMode ? { followUpMode } : undefined,
        submissionAction,
      );
    },
  };
}

export function applySelectedSessionProjection(
  state: {
    chatEffectiveQueueMode?: GatewaySessionRow["effectiveQueueMode"];
    chatQueueModeOverride?: GatewaySessionRow["queueMode"];
    selectedChatSessionArchived: boolean;
    selectedChatSessionIncognito: boolean;
  },
  session: GatewaySessionRow | undefined,
): session is GatewaySessionRow {
  if (!session) {
    return false;
  }
  state.selectedChatSessionArchived = session.archived === true;
  state.selectedChatSessionIncognito = session.incognito === true;
  state.chatQueueModeOverride = session.queueMode;
  state.chatEffectiveQueueMode = session.effectiveQueueMode;
  return true;
}

const MAX_TRACKED_SESSION_ROWS = 256;

export class SessionParticipationTracker {
  private readonly lastBlocked = new Map<string, boolean>();

  reset(): void {
    this.lastBlocked.clear();
  }

  resolve(params: {
    catalog: boolean;
    listLoading: boolean;
    sessionKey: string;
    session: Pick<GatewaySessionRow, "sharingRole" | "visibility" | "invitedAccess"> | undefined;
  }): boolean {
    if (params.catalog) {
      return false;
    }
    if (params.session) {
      const blocked =
        params.session.invitedAccess !== undefined &&
        params.session.sharingRole !== "owner" &&
        params.session.sharingRole !== "admin"
          ? params.session.invitedAccess !== "send"
          : params.session.visibility === "draft"
            ? params.session.sharingRole !== "admin" && params.session.sharingRole !== "owner"
            : params.session.visibility !== undefined &&
              params.session.visibility !== "shared" &&
              params.session.sharingRole === "viewer";
      this.lastBlocked.delete(params.sessionKey);
      this.lastBlocked.set(params.sessionKey, blocked);
      if (this.lastBlocked.size > MAX_TRACKED_SESSION_ROWS) {
        const oldest = this.lastBlocked.keys().next().value;
        if (oldest) {
          this.lastBlocked.delete(oldest);
        }
      }
      return blocked;
    }
    return params.listLoading && this.lastBlocked.get(params.sessionKey) === true;
  }
}

export function dismissChatError(state: { chatError?: string | null; lastError: string | null }) {
  state.lastError = null;
  state.chatError = null;
}

export function chatSubmitState(
  state: ChatPageHost,
  unavailable: boolean,
  nativeChat: boolean,
  session?: GatewaySessionRow,
) {
  const historyLoad = getChatHistoryLoadState(state);
  const failure = unavailable && historyLoad.phase === "failed" ? historyLoad.message : null;
  const pendingReason = nativeChat ? chatSendPendingReason(state, state.sessionKey) : null;
  const connectionPendingReason = nativeChat
    ? chatSendPendingReason({ client: state.client, connected: state.connected }, state.sessionKey)
    : null;
  const controlCommand = isChatControlCommand(state.chatMessage);
  const routePending = state.isRouteSessionPending?.() === true;
  const workspaceRemoved = session?.worktreeState && session.worktreeState !== "ready";
  return {
    initialSubmission:
      nativeChat &&
      state.chatMessages.length === 1 &&
      Boolean(
        state.chatSubmissions?.readInitial(state.sessionKey, state.client, state.currentSessionId),
      ),
    goalResumeBusy:
      (session?.goal?.status === "active" && (!nativeChat || unavailable)) ||
      chatGoalResumeBusy(state, session),
    ...(workspaceRemoved || routePending || (connectionPendingReason && !controlCommand)
      ? { canSend: false }
      : {}),
    submitDisabledReason: workspaceRemoved
      ? t("chat.composer.workspaceRemoved")
      : (pendingReason ??
        (routePending || unavailable ? (failure ?? t("chat.thread.loading")) : null)),
    submitPending:
      routePending || pendingReason !== null || (unavailable && historyLoad.phase !== "failed"),
    onDraftChange: (...args: Parameters<ChatPageHost["handleChatDraftChange"]>) => {
      state.handleChatDraftChange(...args);
    },
  };
}

export function resolveChatPaneFollowUpMode(
  state: ChatPageHost,
  session: GatewaySessionRow | undefined,
  runtimeConfig: ApplicationContext["runtimeConfig"]["state"],
) {
  const mode = resolveControlUiFollowUpMode(
    state.settings.chatFollowUpMode,
    resolveControlUiServerQueueMode(currentDisplayRuntimeConfig(runtimeConfig), {
      configNeedsApply: runtimeConfig.configNeedsApply,
      effectiveMode: state.chatEffectiveQueueMode,
      sessionMetadataLoaded: session !== undefined || state.chatEffectiveQueueMode !== undefined,
      sessionMode: state.chatQueueModeOverride,
    }),
  );
  if (mode !== "steer" || state.settings.chatFollowUpMode) {
    return mode;
  }
  if (isInitialChatHistoryUnavailable(state) && !hasDirectSessionRun(state)) {
    return undefined;
  }
  return state.chatQueue.some((item) => item.sendState !== "failed") ||
    getChatPendingInputs(state)?.queuedCount
    ? "followup"
    : mode;
}

export function waitsBehindQuestion(
  mode: ControlUiFollowUpMode | undefined,
  questions: ChatProps["gatewayQuestionPrompts"],
  runId: string | undefined,
): boolean {
  return (
    mode !== undefined &&
    mode !== "steer" &&
    mode !== "interrupt" &&
    runId !== undefined &&
    questions?.some((prompt) => prompt.status === "pending" && prompt.runId === runId) === true
  );
}
