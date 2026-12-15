import { createMemo, onSettled, Show } from "solid-js";
import {
  describeRunFailureRecovery,
  ERROR_DETAILS_SEPARATOR,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  requestedFailureRecoveries,
  type RunFailureRecovery,
} from "../../../../../src/shared/run-failure-notice.js";
import { handleCopyButton } from "../../../components/copy-button-state.ts";
import { registerChatSystemNoticeEnglish } from "../../../i18n/locales/en-chat-system-notice.ts";
import { getLocale, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { resolveFailedInputText } from "../chat-failed-input.ts";
import { resolveChatStartupErrorPresentation } from "../session-startup-error-presentation.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { readChatFailurePresentation } from "./chat-failure-presentation.ts";
import {
  isSingleFailure,
  readChatFailureTitle,
  readRetiredChatFailureTitle,
  usesProviderModelRecovery,
} from "./chat-failure-text.ts";
import { ChatRunFailureNotice, type ChatRunFailureAction } from "./chat-run-failure-notice.tsx";

export { bindChatPaneRunRecovery } from "../chat-pane-run-recovery.ts";
export { createChatPaneRetryTimer } from "./chat-scheduled-retry.tsx";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

export function ChatFailedReply(props: ChatNoticeProps) {
  return (
    <Show when={props.item.failure} fallback={<RunFailure {...props} />}>
      <div
        class="chat-group chat-run-failure-row"
        data-chat-row-key={props.item.key}
        data-ts={String(props.item.timestamp)}
      >
        <ChatRunFailureNotice
          title={props.item.text}
          description={props.item.description}
          files={props.item.files}
          actions={[]}
        />
      </div>
    </Show>
  );
}

function RunFailure(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const retirement = () => props.recovery?.failureRetirement?.(failure().runId);
  const retired = () => retirement() !== undefined;
  const retiredTitle = createMemo(() =>
    retired()
      ? readRetiredChatFailureTitle(failure(), props.item.repeatCount, retirement() === "inline")
      : undefined,
  );
  const activeRecovery = () => {
    const recovery = props.recovery;
    return recovery?.failureActionsRunId === failure().runId && !recovery.runActive && !retired()
      ? recovery
      : undefined;
  };
  const submittedText = () => {
    const recovery = activeRecovery();
    const history = recovery?.historyState;
    return props.allowTextRecovery &&
      recovery?.connected &&
      recovery.userId &&
      recovery.messages &&
      history?.currentSessionId &&
      history.sessionKey === recovery.sessionKey &&
      history.currentSessionId === recovery.selectedSession?.sessionId
      ? resolveFailedInputText(recovery.messages, failure().runId, recovery.userId)
      : undefined;
  };
  const matchedText = createMemo(submittedText);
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
    new Date(resetAt() ?? 0).toLocaleTimeString(getLocale(), {
      hour: "numeric",
      minute: "2-digit",
    }),
  );
  const retryDate = createMemo(() => new Date(resetAt() ?? 0).toLocaleString(getLocale()));
  const waiting = () => {
    const timer = activeRecovery()?.retryTimer;
    const deadline = resetAt();
    return timer?.runId === failure().runId && deadline !== undefined
      ? { resetAt: deadline, time: retryTime(), title: retryDate(), cancel: timer.cancel }
      : undefined;
  };
  const modelsAction = createMemo(() => {
    const { runId, cause } = failure();
    return cause && activeRecovery()?.runFailureModelsAction?.(runId, cause.provider);
  });
  const resolvedPresentation = createMemo(() =>
    readChatFailurePresentation(failure(), props.modelCatalog, {
      startNewSession: Boolean(activeRecovery()?.onStartNewSession),
      openModels: () => Boolean(modelsAction()),
      chooseModel: Boolean(activeRecovery()?.onChooseRunFailureModel),
    }),
  );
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
  const startup = createMemo(() => resolveChatStartupErrorPresentation(failure().summary));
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
    const canRecoverWithModel = usesProviderModelRecovery(notice);
    const deadline = notice.cause?.rateLimitResetAt;
    const retry = () => activeRecovery()?.onRetryRun?.(initialRunId);
    const resetRetry = deadline !== undefined && Boolean(recovery.onRetryRun);
    const presentation = resolvedPresentation();
    const requested: readonly RunFailureRecovery[] =
      notice.summaryAsTitle && !notice.cause && !presentation
        ? []
        : requestedFailureRecoveries(presentation);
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
    const continueRun =
      canRecoverWithModel && (!resetRetry || futureReset)
        ? recovery.providerFailureContinue?.(notice)
        : undefined;
    if (continueRun) {
      admitted.push({ id: "continue", run: continueRun });
    }
    const chatAction = requested.find(
      (id) => id !== "open_models" && id !== "choose_model" && Boolean(handler[id]),
    );
    if (chatAction && chatAction !== "open_models") {
      add(chatAction);
    }
    if (requested.includes("open_models") && modelsAction()) {
      admitted.push({
        id: "open_models",
        run: () => modelsAction()?.(),
      });
    }
    if (resetRetry && !continueRun) {
      const timer = recovery.retryTimer;
      if (futureReset && timer) {
        const onRetryRun = recovery.onRetryRun;
        if (notice.cause?.failoverReason === "rate_limit" && onRetryRun) {
          const arm = timer.prepare(initialRunId, deadline, () => onRetryRun(initialRunId), true);
          if (arm) {
            onSettled(arm);
          }
        }
        admitted.push({
          id: "schedule_retry",
          label: t("chat.recovery.tryAt", { time: retryTime() }),
          title: retryDate(),
          run: () => timer.prepare(initialRunId, deadline, retry)?.(),
        });
      } else {
        admitted.push({ id: "retry", run: retry });
      }
    }
    return startup()?.newConversation
      ? admitted.filter((action) => action.id !== "retry")
      : admitted;
  });
  const description = () => {
    const recovery = retired() ? undefined : startup()?.recovery;
    if (recovery) {
      return recovery;
    }
    const presentation = resolvedPresentation();
    return actions().length ? describeRunFailureRecovery(presentation) : presentation?.description;
  };
  return (
    <Show
      when={!retired() || retiredTitle() !== undefined}
      fallback={<span class="chat-retired-failure" hidden />}
    >
      <div
        class="chat-group assistant chat-run-failure-row"
        data-chat-row-key={props.item.key}
        data-ts={String(props.item.timestamp)}
        data-run-failure={failure().runId}
      >
        <ChatRunFailureNotice
          copySubmittedText={
            matchedText()
              ? (event) => {
                  const text = submittedText();
                  if (
                    text &&
                    event.currentTarget instanceof HTMLButtonElement &&
                    event.currentTarget.isConnected
                  ) {
                    void handleCopyButton(event, text, t("chat.messages.copyMessageText"), {
                      label: event.currentTarget,
                    });
                  }
                }
              : undefined
          }
          feedback={feedback()}
          title={
            startup()?.title ??
            retiredTitle() ??
            readChatFailureTitle(failure(), resolvedPresentation())
          }
          description={description()}
          details={failure().summary.split(ERROR_DETAILS_SEPARATOR)[1]}
          repeatCount={props.item.repeatCount}
          actions={actions()}
          waiting={waiting()}
          onFocusComposer={props.recovery?.onFocusComposer}
        />
      </div>
    </Show>
  );
}
