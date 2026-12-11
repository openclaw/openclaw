import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { createMemo, createSignal } from "solid-js";
import { readProviderRunFailurePresentation } from "../../../../../src/shared/provider-run-failure-presentation.js";
import { HARNESS_UPDATE_REQUIRED_CODE } from "../../../../../src/shared/run-failure-notice.js";
import { getLocale } from "../../../lib/reactive/i18n.ts";
import { createInterval } from "../../../lib/reactive/timers.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { ChatRunFailureNotice } from "./chat-run-failure-notice.tsx";

export { readModelProviderSettingsLink } from "../../model-providers/settings-link.ts";
export {
  createChatPaneRunRecoveryActions,
  readRunFailureNewSessionAction,
} from "../chat-pane-run-recovery.ts";

export function ChatFailedReply(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const activeRecovery = () => {
    const recovery = props.recovery;
    return recovery?.failureActionsRunId === failure().runId && !recovery.runActive
      ? recovery
      : undefined;
  };
  const [resetTick, advanceResetTick] = createSignal(0);
  // Reevaluate the current action at the deadline without sending a continuation.
  createInterval(
    () => advanceResetTick((tick) => tick + 1),
    () => {
      resetTick();
      const resetAt = failure().cause?.rateLimitResetAt;
      if (resetAt === undefined || !activeRecovery()?.providerFailureContinue) {
        return undefined;
      }
      const remaining = resetAt - Date.now();
      return remaining > 0 ? Math.min(MAX_TIMER_TIMEOUT_MS, Math.ceil(remaining)) : undefined;
    },
  );
  const modelsLink = createMemo(() => {
    const { runId, cause } = failure();
    return cause ? activeRecovery()?.runFailureModelsLink?.(runId, cause.provider) : undefined;
  });
  const resolvedPresentation = createMemo(() => {
    resetTick();
    const { cause, presentation, summaryAsTitle } = failure();
    if (!cause || cause.code === HARNESS_UPDATE_REQUIRED_CODE) {
      return presentation;
    }
    const catalog = props.modelCatalog;
    const provider = catalog?.find((row) => row.provider === cause.provider)?.providerName;
    const model = catalog?.find((row) => row.provider === cause.provider && row.id === cause.model);
    const modelName = model?.name !== model?.id ? model?.name : undefined;
    const rendered = readProviderRunFailurePresentation(cause, {
      names: {
        provider: provider !== cause.provider ? provider : undefined,
        model: modelName,
      },
      openModelsAvailable: () => Boolean(modelsLink()),
      chooseModelAvailable: Boolean(activeRecovery()?.onChooseRunFailureModel),
      locale: getLocale(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (summaryAsTitle) {
      // Keep the producer's approved copy as the description, never the raw error.
      const description = presentation?.title;
      return rendered?.recoveries?.includes("open_models") &&
        !presentation?.description &&
        description &&
        description !== rendered.title
        ? { ...rendered, description }
        : presentation;
    }
    if (!rendered) {
      return presentation;
    }
    return {
      ...rendered,
      description:
        cause.failoverReason === "rate_limit" && cause.rateLimitResetAt === undefined && !modelName
          ? (presentation?.description ?? rendered.description)
          : rendered.description,
      details: presentation?.details,
    };
  });
  const feedback = () => {
    const recovery = props.recovery;
    const agentId = recovery?.currentAgentId ?? recovery?.fullMessageAgentId;
    return recovery?.sessionKey && agentId
      ? {
          sessionKey: recovery.sessionKey,
          agentId,
          runId: failure().runId,
          repeatCount: props.item.repeatCount ?? 1,
        }
      : undefined;
  };
  const actions = createMemo(() => {
    resetTick();
    const recovery = activeRecovery();
    if (!recovery) {
      return undefined;
    }
    // Bind the displayed failure: an open confirmation must not retarget a newer run.
    const notice = failure();
    const initialRunId = notice.runId;
    const initialUpdateSummary =
      notice.cause?.code === HARNESS_UPDATE_REQUIRED_CODE ? notice.summary : undefined;
    const providerModelRecovery =
      notice.cause?.failoverReason === "rate_limit" || notice.cause?.failoverReason === "billing";
    return {
      onRetry:
        !providerModelRecovery && recovery.onRetryRun && (props.item.repeatCount ?? 1) === 1
          ? () => activeRecovery()?.onRetryRun?.(initialRunId)
          : undefined,
      onContinue: providerModelRecovery ? recovery.providerFailureContinue?.(notice) : undefined,
      onChooseModel:
        (providerModelRecovery || resolvedPresentation()?.recoveries?.includes("choose_model")) &&
        recovery.onChooseRunFailureModel
          ? () => activeRecovery()?.onChooseRunFailureModel?.(initialRunId)
          : undefined,
      onStartNewSession: recovery.onStartNewSession
        ? () => activeRecovery()?.onStartNewSession?.(initialRunId, initialUpdateSummary)
        : undefined,
      onRefresh: recovery.onRefreshRunFailure
        ? () => activeRecovery()?.onRefreshRunFailure?.(initialRunId)
        : undefined,
    };
  });
  return (
    <div
      class="chat-group assistant chat-run-failure-row"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
      data-run-failure={failure().runId}
    >
      <ChatRunFailureNotice
        historical={Boolean(props.recovery) && !activeRecovery()}
        feedback={feedback()}
        curatedTitle={failure().summaryAsTitle ? failure().summary : undefined}
        cause={failure().cause}
        presentation={resolvedPresentation()}
        providerPresentation={props.modelCatalog?.find(
          (model) => model.provider === failure().cause?.provider,
        )}
        onRetry={actions()?.onRetry}
        onContinue={actions()?.onContinue}
        onChooseModel={actions()?.onChooseModel}
        onStartNewSession={actions()?.onStartNewSession}
        modelsLink={
          resolvedPresentation()?.recoveries?.includes("open_models") ? modelsLink() : undefined
        }
        onRefresh={actions()?.onRefresh}
      />
    </div>
  );
}
