import { resolveModelRuntimeRoute } from "../../../../src/shared/model-runtime-route.js";
import type { RunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { normalizeChatModelProviderId } from "../../lib/chat/model-ref.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import {
  readModelProviderSettingsAction,
  type ModelProviderSettingsAction,
} from "../model-providers/settings-action.ts";
import { newSessionSearch } from "../new-session/location.ts";
import { canContinueBillingFailure } from "./chat-billing-recovery.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import {
  canCreateChatSession,
  resolveChatAgentId,
  selectedChatSessionRow,
} from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";
import { chatFailureRunId } from "./run-lifecycle.ts";

export function bindChatPaneRunRecovery(
  state: ChatPageHost,
  context: Pick<
    ApplicationContext,
    "gateway" | "navigate" | "placementStartup" | "settingsAgentSelection"
  >,
  options: Omit<
    Parameters<typeof createChatPaneRunRecoveryActions>[1],
    | "isCurrent"
    | "latestFailedRunId"
    | "onRefreshRunFailure"
    | "onStartNewSession"
    | "runFailureModelsAction"
  > & {
    isCurrent: () => boolean;
    modelSettingsAgentId?: string;
    refreshHistory?: () => void;
  },
  createSession: ((summary: string) => Promise<boolean>) | undefined,
) {
  const { modelSettingsAgentId, refreshHistory } = options;
  const selected = () => selectedChatSessionRow(state);
  return createChatPaneRunRecoveryActions(state, {
    ...options,
    latestFailedRunId: () => chatFailureRunId(state.chatRunError, selected(), state.chatMessages),
    runFailureModelsAction: modelSettingsAgentId
      ? (provider) =>
          readModelProviderSettingsAction(
            context,
            modelSettingsAgentId,
            provider,
            state.modelAuthStatusResult,
          )
      : undefined,
    onStartNewSession:
      createSession && readRunFailureNewSessionAction(state, context, createSession),
    onRefreshRunFailure:
      state.connected && hasOperatorSelfReadAccess(context.gateway.snapshot.hello?.auth ?? null)
        ? refreshHistory
        : undefined,
  });
}

function readRunFailureNewSessionAction(
  state: ChatPageHost,
  context: Pick<ApplicationContext, "gateway" | "navigate">,
  createSession: (summary: string) => Promise<boolean>,
) {
  const agentId = resolveChatAgentId(state);
  if (
    !agentId ||
    state.sessionsLoading ||
    !canCreateChatSession(state) ||
    !readSessionMethodAccess(context.gateway.snapshot, {
      method: "sessions.create",
      params: {},
      sessionScope: true,
    }).allowed
  ) {
    return undefined;
  }
  return (harnessUpdateSummary?: string) => {
    if (harnessUpdateSummary !== undefined) {
      void createSession(harnessUpdateSummary);
    } else {
      context.navigate("new-session", { search: newSessionSearch(agentId) });
    }
  };
}

export function createChatPaneRunRecoveryActions(
  state: Pick<
    ChatPageHost,
    "sessionKey" | "connected" | "chatRunId" | "chatSending" | "handleSendChat"
  > &
    Partial<Pick<ChatPageHost, "chatStream">>,
  options: {
    canSend: boolean;
    canRetry?: boolean;
    cancelRetry?: () => void;
    isCurrent: () => boolean;
    latestFailedRunId: () => string | undefined;
    canContinue?: () => boolean;
    readConfirmedModel?: () =>
      | Pick<GatewaySessionRow, "modelProvider" | "model" | "agentRuntime">
      | undefined;
    openFailureModelPicker?: () => void;
    onStartNewSession?: (harnessUpdateSummary?: string) => void;
    runFailureModelsAction?: (provider: string) => ModelProviderSettingsAction | undefined;
    onRefreshRunFailure?: () => void;
  },
): Pick<
  ChatProps,
  | "onRetryRun"
  | "providerFailureContinue"
  | "onChooseRunFailureModel"
  | "onStartNewSession"
  | "runFailureModelsAction"
  | "onRefreshRunFailure"
> {
  const sessionKey = state.sessionKey;
  const retryModel = options.readConfirmedModel?.();
  const isCurrentSession = () =>
    options.isCurrent() && state.sessionKey === sessionKey && state.connected;
  const ownsFailure = (runId: string) =>
    isCurrentSession() &&
    !state.chatRunId &&
    state.chatStream == null &&
    options.latestFailedRunId() === runId;
  const canAct = (runId: string) => ownsFailure(runId) && !state.chatSending;
  const continuation =
    "Continue from where you stopped. Check which actions already completed before retrying anything.";
  let sending = false;
  const sendContinuation = (runId: string) => {
    if (sending) {
      return;
    }
    sending = true;
    options.cancelRetry?.();
    void state.handleSendChat(continuation, { recoveryRunId: runId }).finally(() => {
      sending = false;
    });
  };
  const canContinueProviderFailure = (notice: RunFailureNotice) => {
    const { runId, cause } = notice;
    if (
      !ownsFailure(runId) ||
      options.canContinue?.() !== true ||
      (cause?.failoverReason !== "rate_limit" && cause?.failoverReason !== "billing")
    ) {
      return false;
    }
    if (cause.failoverReason === "billing") {
      return canContinueBillingFailure(notice, options.readConfirmedModel?.());
    }
    if (cause.rateLimitResetAt !== undefined && cause.rateLimitResetAt <= Date.now()) {
      return true;
    }
    const route = options.readConfirmedModel?.();
    const provider = route?.modelProvider && normalizeChatModelProviderId(route.modelProvider);
    if (
      !route?.model?.trim() ||
      !provider ||
      provider === normalizeChatModelProviderId(cause.provider)
    ) {
      return false;
    }
    if (cause.provider === "claude-cli") {
      const runtime = resolveModelRuntimeRoute(provider, route.agentRuntime?.id);
      return runtime !== "claudeCli" && (provider !== "anthropic" || runtime === "anthropicApi");
    }
    return true;
  };
  return {
    providerFailureContinue:
      options.canSend && options.canRetry !== false && options.canContinue
        ? (notice) =>
            canContinueProviderFailure(notice)
              ? () => {
                  if (canAct(notice.runId) && canContinueProviderFailure(notice)) {
                    sendContinuation(notice.runId);
                  }
                }
              : undefined
        : undefined,
    onChooseRunFailureModel: options.openFailureModelPicker
      ? (runId) => {
          if (canAct(runId)) {
            options.openFailureModelPicker?.();
          }
        }
      : undefined,
    onRetryRun:
      options.canSend && options.canRetry !== false
        ? (runId) => {
            const model = options.readConfirmedModel?.();
            if (
              canAct(runId) &&
              model?.modelProvider === retryModel?.modelProvider &&
              model?.model === retryModel?.model &&
              model?.agentRuntime?.id === retryModel?.agentRuntime?.id
            ) {
              sendContinuation(runId);
            }
          }
        : undefined,
    onStartNewSession:
      options.canSend && options.onStartNewSession
        ? (runId, harnessUpdateSummary) => {
            if (canAct(runId)) {
              options.onStartNewSession?.(harnessUpdateSummary);
            }
          }
        : undefined,
    runFailureModelsAction: options.runFailureModelsAction
      ? (runId, provider) => {
          if (!ownsFailure(runId) || !options.runFailureModelsAction?.(provider)) {
            return undefined;
          }
          return () => {
            if (canAct(runId)) {
              options.runFailureModelsAction?.(provider)?.();
            }
          };
        }
      : undefined,
    onRefreshRunFailure: options.onRefreshRunFailure
      ? (runId) => {
          if (canAct(runId)) {
            options.onRefreshRunFailure?.();
          }
        }
      : undefined,
  };
}
