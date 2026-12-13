import { createMemo, Show } from "solid-js";
import {
  describeRunFailureRecovery,
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureRecovery,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { ChatRunFailureNotice, type ChatRunFailureAction } from "./chat-run-failure-notice.tsx";

export { readModelProviderSettingsLink } from "../../model-providers/settings-link.ts";
export {
  createChatPaneRunRecoveryActions,
  readRunFailureNewSessionAction,
} from "../chat-pane-run-recovery.ts";

const isSingleFailure = (repeatCount: number | undefined) => (repeatCount ?? 1) === 1;

export function ChatFailedReply(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const retired = () => props.recovery?.isFailureRetired?.(failure().runId);
  const activeRecovery = () => {
    const recovery = props.recovery;
    return recovery?.failureActionsRunId === failure().runId && !recovery.runActive && !retired()
      ? recovery
      : undefined;
  };
  const resetAt = () => failure().cause?.rateLimitResetAt;
  const resetPending = createMemo(() => {
    const deadline = resetAt();
    return (
      deadline !== undefined &&
      Boolean(activeRecovery()) &&
      deadline > Date.now() &&
      deadline > readVisibleTime(1_000)
    );
  });
  const retryTime = createMemo(() =>
    new Date(resetAt() ?? 0).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
  );
  const retryDate = createMemo(() => new Date(resetAt() ?? 0).toLocaleString());
  const waiting = () => {
    const timer = activeRecovery()?.retryTimer;
    const deadline = resetAt();
    return timer?.runId === failure().runId && deadline !== undefined
      ? { resetAt: deadline, time: retryTime(), title: retryDate(), cancel: timer.cancel }
      : undefined;
  };
  const modelsLink = createMemo(() => {
    const { runId, cause } = failure();
    return cause && activeRecovery()?.runFailureModelsLink?.(runId, cause.provider);
  });
  const resolvePresentation = (possibleRecovery: boolean) => {
    const { cause, presentation, summaryAsTitle } = failure();
    if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE) {
      return (
        presentation ??
        (possibleRecovery || activeRecovery()?.onStartNewSession
          ? HARNESS_UPDATE_PRESENTATION
          : undefined)
      );
    }
    if (!cause) {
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
      openModelsAvailable: () => possibleRecovery || Boolean(modelsLink()),
      chooseModelAvailable: possibleRecovery || Boolean(activeRecovery()?.onChooseRunFailureModel),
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
  };
  const resolvedPresentation = createMemo(() => resolvePresentation(false));
  const requestedRecoveries = (presentation: ReturnType<typeof resolvePresentation>) =>
    presentation ? (presentation.recoveries ?? []) : (["retry"] as const);
  const providerModelRecovery = () => {
    const reason = failure().cause?.failoverReason;
    return reason === "rate_limit" || reason === "billing";
  };
  const textOnly = () => {
    const presentation = resolvePresentation(true);
    return (
      !presentation?.description &&
      !providerModelRecovery() &&
      resetAt() === undefined &&
      !requestedRecoveries(presentation).some(
        (id) => id !== "retry" || isSingleFailure(props.item.repeatCount),
      )
    );
  };
  const feedback = () => {
    const recovery = retired() ? undefined : props.recovery;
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
    const futureReset = resetPending();
    const recovery = activeRecovery();
    if (!recovery) {
      return [];
    }
    // Bind the displayed failure: an open confirmation must not retarget a newer run.
    const notice = failure();
    const initialRunId = notice.runId;
    const initialUpdateSummary =
      notice.cause?.code === HARNESS_UPDATE_REQUIRED_CODE ? notice.summary : undefined;
    const canRecoverWithModel = providerModelRecovery();
    const deadline = notice.cause?.rateLimitResetAt;
    const retry = () => activeRecovery()?.onRetryRun?.(initialRunId);
    const resetRetry = deadline !== undefined && Boolean(recovery.onRetryRun);
    const requested: readonly RunFailureRecovery[] = requestedRecoveries(resolvedPresentation());
    const handler = {
      retry:
        !canRecoverWithModel && recovery.onRetryRun && isSingleFailure(props.item.repeatCount)
          ? retry
          : undefined,
      choose_model:
        (canRecoverWithModel || requested.includes("choose_model")) &&
        recovery.onChooseRunFailureModel
          ? () => activeRecovery()?.onChooseRunFailureModel?.(initialRunId)
          : undefined,
      start_new_session: recovery.onStartNewSession
        ? () => activeRecovery()?.onStartNewSession?.(initialRunId, initialUpdateSummary)
        : undefined,
      refresh: recovery.onRefreshRunFailure
        ? () => activeRecovery()?.onRefreshRunFailure?.(initialRunId)
        : undefined,
    };
    const admitted: ChatRunFailureAction[] = [];
    const add = (id: keyof typeof handler) => {
      const run = handler[id];
      if (run) {
        admitted.push({ id, run });
      }
    };
    add("choose_model");
    if (canRecoverWithModel && !resetRetry) {
      const run = recovery.providerFailureContinue?.(notice);
      if (run) {
        admitted.push({ id: "continue", run });
      }
    }
    const chatAction = requested.find(
      (id) => id !== "open_models" && id !== "choose_model" && Boolean(handler[id]),
    );
    if (chatAction && chatAction !== "open_models") {
      add(chatAction);
    }
    const link = requested.includes("open_models") ? modelsLink() : undefined;
    if (link) {
      admitted.push({ id: "open_models", href: link.href, run: () => modelsLink()?.open() });
    }
    if (deadline !== undefined && resetRetry) {
      const timer = recovery.retryTimer;
      if (futureReset && timer) {
        admitted.push({
          id: "schedule_retry",
          label: t("chat.recovery.tryAt", { time: retryTime() }),
          title: retryDate(),
          run: () => timer.schedule(initialRunId, deadline, retry),
        });
      } else {
        admitted.push({ id: "retry", run: retry });
      }
    }
    return admitted;
  });
  const title = () => {
    const presentation = resolvedPresentation();
    if (presentation) {
      return presentation.title;
    }
    const { summaryAsTitle, summary } = failure();
    const curated = summaryAsTitle
      ? formatWebUiIconErrorText(summary).trim().split(/\r?\n/u, 1)[0]
      : undefined;
    return curated && curated.length <= 240 ? curated : t("chat.recovery.failedTitle");
  };
  const description = () => {
    if (props.recovery && !activeRecovery()) {
      return undefined;
    }
    const presentation = resolvedPresentation();
    return actions().length ? describeRunFailureRecovery(presentation) : presentation?.description;
  };
  return (
    <Show
      when={!retired() || (!props.recovery?.failurePresentationPending && textOnly())}
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <div
        class="chat-group assistant chat-run-failure-row"
        data-chat-row-key={props.item.key}
        data-ts={String(props.item.timestamp)}
        data-run-failure={failure().runId}
      >
        <ChatRunFailureNotice
          feedback={feedback()}
          title={title()}
          description={description()}
          repeatCount={props.item.repeatCount}
          actions={actions()}
          waiting={waiting()}
          onFocusComposer={props.recovery?.onFocusComposer}
        />
      </div>
    </Show>
  );
}
