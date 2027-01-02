import { createMemo, Match, onSettled, Show, Switch } from "solid-js";
import { readStandaloneClaudeLimitReset } from "../../../../../src/shared/claude-cli-usage-limit.js";
import {
  describeRunFailureRecovery,
  ERROR_DETAILS_SEPARATOR,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import { CLAUDE_FIVE_HOUR_LIMIT_CODE } from "../../../../../src/shared/provider-run-failure-shape.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  SESSION_REFRESH_GUIDANCE,
  requestedFailureRecoveries,
  type RunFailureNotice,
  type RunFailureRecovery,
} from "../../../../../src/shared/run-failure-notice.js";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { registerChatSystemNoticeEnglish } from "../../../i18n/locales/en-chat-system-notice.ts";
import type { ChatRunError } from "../../../lib/chat/chat-types.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { getLocale, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { usePresentedTime } from "../../../lib/solid/presentation.ts";
import { openModelProviderSettings } from "../../model-providers/navigation.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { readChatFailurePresentation } from "./chat-failure-presentation.ts";
import {
  isSingleFailure,
  readChatFallbackFailureText,
  readChatFailureTitle,
  readRetiredChatFailureTitle,
  usesProviderModelRecovery,
} from "./chat-failure-text.ts";
import { ChatRunFailureNotice, type ChatRunFailureAction } from "./chat-run-failure-notice.tsx";

export { bindChatPaneRunRecovery } from "../chat-pane-run-recovery.ts";
export { createChatPaneRetryTimer } from "./chat-scheduled-retry.tsx";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

export function ChatFailedReply(props: ChatNoticeProps) {
  const notice = createMemo(() => {
    const error = props.item.fallbackRunError;
    return (
      props.item.runError ??
      (error?.runId && error.failureCause
        ? { runId: error.runId, summary: error.summary, cause: error.failureCause }
        : undefined)
    );
  });
  return (
    <Switch
      fallback={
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
      }
    >
      <Match when={notice()}>{(failure) => <RunFailure {...props} failure={failure()} />}</Match>
      <Match when={props.item.fallbackRunError}>
        {(error) => <FallbackRunFailure {...props} error={error()} />}
      </Match>
    </Switch>
  );
}

function FallbackRunFailure(props: ChatNoticeProps & { error: ChatRunError }) {
  const app = useOptionalApplication();
  const text = createMemo(() => readChatFallbackFailureText(props.error.summary));
  const stop = () => props.error.kind === "stop";
  const busy = () => props.error.kind === "state_contention";
  const stopDiagnostic = () => (stop() && text().details ? text().message : undefined);
  const actions = createMemo((): ChatRunFailureAction[] => {
    if (props.error.kind === "auth_refresh" && app) {
      return [
        { id: "open_models", run: () => openModelProviderSettings(app, props.error.provider) },
      ];
    }
    const refresh = props.recovery?.onRefresh;
    return refresh && (stop() || busy() || props.error.summary.startsWith(SESSION_REFRESH_GUIDANCE))
      ? [
          {
            id: busy() ? "check_status" : "refresh",
            disabled: !props.recovery?.connected,
            run: () => void refresh(),
          },
        ]
      : [];
  });
  return (
    <div
      class="chat-group assistant chat-run-failure-row"
      data-chat-row-key={props.item.key}
      data-ts={String(props.item.timestamp)}
    >
      <ChatRunFailureNotice
        title={text().title}
        card={actions().length > 0 || (stop() && Boolean(text().details))}
        alert={!busy()}
        details={stop() ? undefined : text().details}
        files={stopDiagnostic()}
        detailsAction={
          <Show when={stopDiagnostic()}>
            {(diagnostic) => (
              <CopyButton text={diagnostic()} idleLabel={t("chat.copyError")} bare iconFeedback />
            )}
          </Show>
        }
        actions={actions()}
        usageDetails={props.recovery?.readUsageLimitDetails?.(props.error.runId)}
      />
    </div>
  );
}

function RunFailure(props: ChatNoticeProps & { failure: RunFailureNotice }) {
  const readTime = usePresentedTime();
  const failure = () => props.failure;
  const retirement = () => props.recovery?.failureRetirement?.(failure().runId);
  const retired = () => retirement() !== undefined;
  const activeRecovery = () => {
    const recovery = props.recovery;
    return recovery?.failureActionsRunId === failure().runId && !recovery.runActive && !retired()
      ? recovery
      : undefined;
  };
  const claudeRateLimit = () =>
    failure().cause?.provider === "claude-cli" &&
    failure().cause?.failoverReason === "rate_limit" &&
    (!failure().cause?.code || failure().cause?.code === CLAUDE_FIVE_HOUR_LIMIT_CODE) &&
    !failure().summaryAsTitle;
  const resetAt = () => failure().cause?.rateLimitResetAt;
  const resetPending = createMemo(() => {
    const deadline = resetAt();
    return (
      deadline !== undefined &&
      Boolean(activeRecovery()) &&
      deadline > Date.now() &&
      deadline > readTime(1_000)
    );
  });
  const retryDay = createMemo(() => {
    const deadline = resetAt();
    if (deadline === undefined || !resetPending()) {
      return undefined;
    }
    const today = new Date(readTime(1_000));
    const reset = new Date(deadline);
    return reset.toDateString() === today.toDateString()
      ? undefined
      : reset.getFullYear() === today.getFullYear()
        ? "day"
        : "year";
  });
  const retryTime = createMemo(() => {
    const day = retryDay();
    const reset = new Date(resetAt() ?? 0);
    const locale = getLocale();
    const time = reset.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
    if (!day) {
      return time;
    }
    const date = reset.toLocaleDateString(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: day === "year" ? "numeric" : undefined,
    });
    return `${time} (${date})`;
  });
  const retryDate = createMemo(() => new Date(resetAt() ?? 0).toLocaleString(getLocale()));
  const waiting = () => {
    const timer = activeRecovery()?.retryTimer;
    const deadline = resetAt();
    return timer?.runId === failure().runId && deadline !== undefined
      ? {
          resetAt: deadline,
          time: retryTime(),
          dated: Boolean(retryDay()),
          title: retryDate(),
          cancel: timer.cancel,
        }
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
  const retiredTitle = createMemo(() =>
    retired()
      ? readRetiredChatFailureTitle(
          failure(),
          props.item.repeatCount,
          retirement() === "inline",
          resolvedPresentation(),
        )
      : undefined,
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
        if (timer.prepare(initialRunId, deadline, retry)) {
          admitted.push({
            id: "schedule_retry",
            label: t("chat.recovery.tryAt", { time: retryTime() }),
            title: retryDate(),
            run: () => timer.prepare(initialRunId, deadline, retry)?.(),
          });
        }
      } else if (!futureReset || !claudeRateLimit()) {
        admitted.push({ id: "retry", run: retry });
      }
    }
    return admitted;
  });
  const description = () => {
    const presentation = resolvedPresentation();
    if (claudeRateLimit()) {
      return undefined;
    }
    return actions().length ? describeRunFailureRecovery(presentation) : presentation?.description;
  };
  const detail = () => failure().summary.split(ERROR_DETAILS_SEPARATOR)[1];
  const oldLimit = createMemo(() => {
    const text = detail();
    return claudeRateLimit() && text ? readStandaloneClaudeLimitReset(text) : undefined;
  });
  const claudeLimitTitle = () => {
    const old = oldLimit();
    return failure().cause?.code === CLAUDE_FIVE_HOUR_LIMIT_CODE ||
      (old?.kind ?? old?.plan)?.toLowerCase() === "5-hour"
      ? t("chat.recovery.claudeFiveHourLimit")
      : t("chat.recovery.claudeRateLimit");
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
          usageDetails={
            retired() ? undefined : props.recovery?.readUsageLimitDetails?.(failure().runId)
          }
          feedback={feedback()}
          title={
            retiredTitle() ??
            (claudeRateLimit()
              ? claudeLimitTitle()
              : readChatFailureTitle(failure(), resolvedPresentation()))
          }
          card={!retired() && claudeRateLimit()}
          description={retired() ? undefined : description()}
          details={retired() || oldLimit() ? undefined : detail()}
          repeatCount={props.item.repeatCount}
          actions={actions()}
          waiting={waiting()}
          onFocusComposer={props.recovery?.onFocusComposer}
        />
      </div>
    </Show>
  );
}
