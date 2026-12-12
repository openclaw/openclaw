import type { RunFailureNotice } from "../../../../src/shared/run-failure-notice.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { normalizeChatModelProviderId } from "../../lib/chat/model-ref.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import type { ModelProviderSettingsLink } from "../model-providers/settings-link.ts";
import { newSessionSearch } from "../new-session/location.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { canCreateChatSession, resolveChatAgentId } from "./chat-state-route.ts";
import type { ChatProps } from "./chat-view.tsx";

export function readRunFailureNewSessionAction(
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
    readConfirmedModel?: () => Pick<GatewaySessionRow, "modelProvider" | "model"> | undefined;
    openFailureModelPicker?: () => void;
    onStartNewSession?: (harnessUpdateSummary?: string) => void;
    runFailureModelsLink?: (provider: string) => ModelProviderSettingsLink | undefined;
    onRefreshRunFailure?: () => void;
  },
): Pick<
  ChatProps,
  | "onRetryRun"
  | "providerFailureContinue"
  | "onChooseRunFailureModel"
  | "onStartNewSession"
  | "runFailureModelsLink"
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
  const sendContinuation = (runId: string) => {
    options.cancelRetry?.();
    void state.handleSendChat(continuation, { recoveryRunId: runId });
  };
  const canContinueProviderFailure = ({ runId, cause }: RunFailureNotice) => {
    if (
      !ownsFailure(runId) ||
      options.canContinue?.() !== true ||
      (cause?.failoverReason !== "rate_limit" && cause?.failoverReason !== "billing")
    ) {
      return false;
    }
    const rateLimited = cause.failoverReason === "rate_limit";
    if (rateLimited) {
      if (cause.rateLimitResetAt === undefined) {
        return false;
      }
      if (cause.rateLimitResetAt <= Date.now()) {
        return true;
      }
    }
    const route = options.readConfirmedModel?.();
    const model = route?.model?.trim().toLowerCase();
    const provider = route?.modelProvider && normalizeChatModelProviderId(route.modelProvider);
    if (!model || !provider) {
      return false;
    }
    if (provider !== normalizeChatModelProviderId(cause.provider)) {
      return true;
    }
    // Switching models under the same provider does not establish a different billing account.
    return rateLimited && cause.model !== undefined && model !== cause.model.toLowerCase();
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
              model?.model === retryModel?.model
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
    runFailureModelsLink: options.runFailureModelsLink
      ? (runId, provider, retired) => {
          const link = (retired || ownsFailure(runId)) && options.runFailureModelsLink?.(provider);
          return link
            ? {
                href: link.href,
                open: () => {
                  if (canAct(runId)) {
                    options.runFailureModelsLink?.(provider)?.open();
                  }
                },
              }
            : undefined;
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
