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

export function ChatFailedReply(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const retired = () => props.recovery?.isFailureRetired?.(failure().runId, props.item.timestamp);
  const activeRecovery = () => {
    const recovery = props.recovery;
    return recovery?.failureActionsRunId === failure().runId && !recovery.runActive && !retired()
      ? recovery
      : undefined;
  };
  const presentationRecovery = () => (retired() ? props.recovery : activeRecovery());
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
    const resolveLink = presentationRecovery()?.runFailureModelsLink;
    if (cause && resolveLink) {
      return retired()
        ? resolveLink(runId, cause.provider, true)
        : resolveLink(runId, cause.provider);
    }
    return undefined;
  });
  const resolvedPresentation = createMemo(() => {
    const { cause, presentation, summaryAsTitle } = failure();
    if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE) {
      return (
        presentation ??
        (presentationRecovery()?.onStartNewSession ? HARNESS_UPDATE_PRESENTATION : undefined)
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
      openModelsAvailable: () => Boolean(modelsLink()),
      chooseModelAvailable: Boolean(presentationRecovery()?.onChooseRunFailureModel),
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
    const recovery = presentationRecovery();
    if (!recovery) {
      return [];
    }
    // Bind the displayed failure: an open confirmation must not retarget a newer run.
    const notice = failure();
    const initialRunId = notice.runId;
    const initialUpdateSummary =
      notice.cause?.code === HARNESS_UPDATE_REQUIRED_CODE ? notice.summary : undefined;
    const providerModelRecovery =
      notice.cause?.failoverReason === "rate_limit" || notice.cause?.failoverReason === "billing";
    const deadline = notice.cause?.rateLimitResetAt;
    const retry = () => activeRecovery()?.onRetryRun?.(initialRunId);
    const resetRetry = deadline !== undefined && Boolean(recovery.onRetryRun);
    const presentation = resolvedPresentation();
    const requested: readonly RunFailureRecovery[] = presentation
      ? (presentation.recoveries ?? [])
      : ["retry"];
    const handler = {
      retry:
        !providerModelRecovery && recovery.onRetryRun && (props.item.repeatCount ?? 1) === 1
          ? retry
          : undefined,
      choose_model:
        (providerModelRecovery || requested.includes("choose_model")) &&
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
    if (providerModelRecovery && !resetRetry) {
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
    if (props.recovery && !presentationRecovery()) {
      return undefined;
    }
    const presentation = resolvedPresentation();
    return actions().length ? describeRunFailureRecovery(presentation) : presentation?.description;
  };
  return (
    <Show
      when={!retired() || (!props.recovery?.failurePresentationPending && !description())}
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
          actions={actions()}
          waiting={waiting()}
          onFocusComposer={props.recovery?.onFocusComposer}
        />
      </div>
    </Show>
  );
}
