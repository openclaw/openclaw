import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, createSignal } from "solid-js";
import type {
  SessionPlacementDiskSpace,
  SessionPlacementWorkerRuntimeInstall,
} from "../../../../packages/gateway-protocol/src/schema/session-placement.ts";
import { hasTerminalControl } from "../../../../packages/terminal-core/src/safe-text.js";
import {
  readRunFailureNotice,
  SESSION_REFRESH_GUIDANCE,
} from "../../../../src/shared/run-failure-notice.js";
import { shellEscapeBackslash as shellQuote } from "../../../../src/shared/shell-quote.js";
import type { ApplicationPlacementStartupStatus } from "../../app/session-placement-startup.ts";
import { handleCopyButton } from "../../components/copy-button-state.ts";
import { formatWebUiIconErrorText } from "../../components/error-presentation.ts";
import { ReportIssueLink } from "../../components/report-issue-link.tsx";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionOptionalEnglish } from "../../i18n/locales/en-chat-session-optional.ts";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { registerNewSessionRuntimeEnglish } from "../../i18n/locales/en-new-session-runtime.ts";
import { formatBytes } from "../../lib/agents/display.ts";
import { findChatSubmissionMessage } from "../../lib/chat/history-message-identity.ts";
import { formatUiErrorDetails } from "../../lib/format-error.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { ToastNotice } from "../../lib/toast-notice.tsx";
import { openModelProviderSettings } from "../model-providers/navigation.ts";
import { EXPECTED_CHAT_REFUSAL } from "./chat-error-state.ts";
import { resumeNativeRecovery } from "./chat-native-recovery.ts";
import type { ChatNativeRecoveryResume } from "./chat-native-recovery.types.ts";
import { isChatSendReconnecting } from "./chat-send-presentation.ts";
import type { ChatComposerNoticesProps, ChatViewNoticesProps } from "./chat-view-notices.tsx";
import { ChatGPTUsageLimit } from "./chatgpt-usage-limit.tsx";
import { ChatSendStatus } from "./components/chat-message-send-status-view.tsx";
import { RemainingConflictPaths } from "./components/chat-workspace-conflict.tsx";
import type { ChatRunError } from "./run-lifecycle.ts";
import type { ProviderPolicyNotice } from "./tool-stream-contract.ts";
import {
  visibleWorkspaceConflictPaths,
  workspaceConflictCount,
  workspaceConflictPathForDisplay,
  type WorkspaceResultConflict,
} from "./workspace-conflict.ts";

registerEnglishCatalog(registerChatSessionOptionalEnglish);
registerEnglishCatalog(registerChatComposerEnglish);

registerNewSessionRuntimeEnglish();
registerChatSessionEnglish();

function NativeRecoveryNotice(props: { resume?: ChatNativeRecoveryResume }) {
  const [pending, setPending] = createSignal(false);
  let resuming = false;
  const resume = async () => {
    if (resuming || !props.resume) {
      return;
    }
    resuming = true;
    setPending(true);
    try {
      await resumeNativeRecovery(props.resume);
    } finally {
      resuming = false;
      setPending(false);
    }
  };
  return (
    <div
      class="chat-composer-neighbor-card chat-composer-neighbor-card--warn chat-native-recovery"
      role="status"
    >
      <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
        <Icon name="alertTriangle" />
      </span>
      <div class="chat-composer-neighbor-card__copy">
        <strong>{t("chat.nativeRecovery.title")}</strong>
        <span>{t("chat.nativeRecovery.body")}</span>
      </div>
      <Show when={props.resume}>
        <button
          type="button"
          class="btn btn--sm"
          disabled={pending()}
          onClick={() => void resume()}
        >
          {t(pending() ? "chat.nativeRecovery.resuming" : "chat.nativeRecovery.resume")}
        </button>
      </Show>
    </div>
  );
}

function workspaceConflictGitCommands(
  conflict: WorkspaceResultConflict,
  requestedPath?: string,
):
  | {
      inspect: string;
      takeCloud: string;
    }
  | undefined {
  const entryPath =
    requestedPath === undefined
      ? conflict.paths.find((candidate) => !hasTerminalControl(candidate))
      : conflict.paths.includes(requestedPath) && !hasTerminalControl(requestedPath)
        ? requestedPath
        : undefined;
  if (!entryPath) {
    return undefined;
  }
  const stagedPath = shellQuote(`${conflict.stagedResultRef}:${entryPath}`);
  const stagedRef = shellQuote(conflict.stagedResultRef);
  const literalPathspec = shellQuote(`:(top,literal)${entryPath}`);
  return {
    inspect: `git show ${stagedPath}`,
    takeCloud: `git checkout ${stagedRef} -- ${literalPathspec}`,
  };
}

function ConflictCopyAction(props: { text: string; label: string }) {
  return (
    <For each={[props.text]}>
      {(text) => {
        let label!: HTMLSpanElement;
        return (
          <button
            class="btn btn--sm chat-copy-btn"
            type="button"
            onClick={(event) => void handleCopyButton(event, text, props.label, { label })}
          >
            <span ref={(element) => (label = element)} data-copy-label>
              {props.label}
            </span>
          </button>
        );
      }}
    </For>
  );
}

function WorkspaceConflictNotice(props: {
  conflict?: WorkspaceResultConflict;
  onDismiss?: () => void;
}) {
  return (
    <Show when={props.conflict}>
      {(conflict) => {
        const count = () => workspaceConflictCount(conflict());
        const visible = createMemo(() => visibleWorkspaceConflictPaths(conflict()));
        const commands = createMemo(() => workspaceConflictGitCommands(conflict()));
        return (
          <details
            class="chat-composer-neighbor-card chat-composer-neighbor-card--warn chat-workspace-conflict-notice"
            role="status"
          >
            <summary class="chat-workspace-conflict-notice__summary">
              <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
                <Icon name="alertTriangle" />
              </span>
              <span class="chat-composer-neighbor-card__copy">
                <strong>
                  {t(
                    count() === 1
                      ? "chat.workspaceConflict.titleOne"
                      : "chat.workspaceConflict.titleMany",
                    { count: String(count()) },
                  )}
                </strong>
                <span>{t("chat.workspaceConflict.summary")}</span>
              </span>
              <span class="chat-workspace-conflict-notice__chevron" aria-hidden="true">
                <Icon name="chevronUp" />
              </span>
              <Show when={props.onDismiss}>
                <button
                  class="chat-error__dismiss"
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    props.onDismiss?.();
                  }}
                  aria-label={t("chat.workspaceConflict.dismiss")}
                >
                  <Icon name="x" />
                </button>
              </Show>
            </summary>
            <div class="chat-workspace-conflict-notice__content">
              <ul class="chat-workspace-conflict-paths">
                <For each={visible().paths}>
                  {(entryPath) => (
                    <li>
                      <code>{workspaceConflictPathForDisplay(entryPath)}</code>
                      <Show when={workspaceConflictGitCommands(conflict(), entryPath)}>
                        {(entryCommands) => (
                          <span class="chat-workspace-conflict-path-actions">
                            <ConflictCopyAction
                              text={entryCommands().inspect}
                              label={t("chat.workspaceConflict.inspectCloud")}
                            />
                            <ConflictCopyAction
                              text={entryCommands().takeCloud}
                              label={t("chat.workspaceConflict.takeCloud")}
                            />
                          </span>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
              <RemainingConflictPaths count={visible().remaining} />
              <details class="chat-workspace-conflict-commands-disclosure">
                <summary>{t("chat.workspaceConflict.showCommands")}</summary>
                <div class="chat-workspace-conflict-ref">
                  <span>{t("chat.workspaceConflict.stagedResult")}</span>
                  <code>{conflict().stagedResultRef}</code>
                  <CopyButton
                    text={conflict().stagedResultRef}
                    idleLabel={t("chat.workspaceConflict.copyStagedResult")}
                  />
                </div>
                <Show
                  when={commands()}
                  fallback={
                    <p class="chat-workspace-conflict-command-help">
                      {t("chat.workspaceConflict.commandsUnavailable")}
                    </p>
                  }
                >
                  {(command) => (
                    <>
                      <div class="chat-workspace-conflict-commands">
                        <For
                          each={
                            [
                              [command().inspect, "inspectCloud", "copyInspectCommand"],
                              [command().takeCloud, "takeCloud", "copyTakeCommand"],
                            ] as const
                          }
                          keyed={(entry) => entry[1]}
                        >
                          {(entry) => (
                            <div>
                              <span>{t(`chat.workspaceConflict.${entry()[1]}`)}</span>
                              <code>{entry()[0]}</code>
                              <CopyButton
                                text={entry()[0]}
                                idleLabel={t(`chat.workspaceConflict.${entry()[2]}`)}
                              />
                            </div>
                          )}
                        </For>
                      </div>
                      <p class="chat-workspace-conflict-command-help">
                        {t("chat.workspaceConflict.commandHelp")}
                      </p>
                    </>
                  )}
                </Show>
              </details>
            </div>
          </details>
        );
      }}
    </Show>
  );
}

function StatusNotice(props: {
  class: string;
  tone: "info" | "warn" | "danger";
  title: string;
  body: string;
  tooltip?: string;
}) {
  return (
    <div
      class={[
        "chat-composer-neighbor-card",
        `chat-composer-neighbor-card--${props.tone}`,
        props.class,
      ]}
      role={props.tone === "danger" ? "alert" : "status"}
      title={props.tooltip}
    >
      <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
        <Icon name={props.tone === "info" ? "info" : "alertTriangle"} />
      </span>
      <div class="chat-composer-neighbor-card__copy">
        <strong>{props.title}</strong>
        <span>{props.body}</span>
      </div>
    </div>
  );
}

function renderDiskSpaceNotice(diskSpace: SessionPlacementDiskSpace | undefined) {
  if (!diskSpace || diskSpace.status === "ok") {
    return undefined;
  }
  const usedPercent =
    diskSpace.totalBytes > 0
      ? Math.round(((diskSpace.totalBytes - diskSpace.availableBytes) / diskSpace.totalBytes) * 100)
      : 0;
  const critical = diskSpace.status === "critical";
  return (
    <StatusNotice
      class="chat-cloud-disk-space-notice"
      tone={critical ? "danger" : "warn"}
      title={t(critical ? "chat.diskSpace.criticalTitle" : "chat.diskSpace.warningTitle")}
      body={t(critical ? "chat.diskSpace.criticalBody" : "chat.diskSpace.warningBody", {
        percent: String(usedPercent),
        free: formatBytes(diskSpace.availableBytes),
      })}
    />
  );
}

function renderWorkerRuntimeInstallNotice(
  install: SessionPlacementWorkerRuntimeInstall | undefined,
) {
  if (!install) {
    return undefined;
  }
  const progress = {
    transferred: formatBytes(install.transferredBytes),
    total: formatBytes(install.totalBytes),
    percent: String(Math.round((install.transferredBytes / install.totalBytes) * 100)),
  };
  const installing = install.phase === "installing";
  const body = installing
    ? t("chat.workerRuntimeInstall.installingBody")
    : t("chat.workerRuntimeInstall.transferringBody", progress);
  // Topbar notices render as compact pills that hide the body, so the title carries progress.
  return (
    <StatusNotice
      class="chat-worker-runtime-install-notice"
      tone="info"
      title={
        installing
          ? t("chat.workerRuntimeInstall.installingTitle")
          : t("chat.workerRuntimeInstall.transferringTitle", progress)
      }
      body={body}
      tooltip={body}
    />
  );
}

// Composer neighbors share the composer's quiet card frame instead of a
// floating toast surface, whose shadow the scrolling context would clip.
const COMPOSER_ERROR_CARD = "chat-composer-neighbor-card chat-composer-neighbor-card--danger";

function ChatErrorNotice(props: {
  class?: string;
  error: string;
  detail?: unknown;
  action?: JSX.Element;
  displayError?: string;
  reportIssue?: boolean;
  summary?: string;
  onDismiss?: () => void;
}) {
  const displayError = () =>
    props.detail === undefined
      ? (props.displayError ?? formatWebUiIconErrorText(props.error))
      : formatUiErrorDetails(props.detail);
  // Keep an expanded diagnostic stable across unrelated session refreshes.
  const toast = createMemo(
    () => {
      const summary = props.detail === undefined ? displayError() : props.error;
      const message = props.summary ?? (summary.trim().split(/\r?\n/u)[0]?.trim() || props.error);
      // Offer details only when they add something beyond the visible message.
      const diagnostic = displayError().trim();
      return {
        message,
        detail:
          diagnostic && diagnostic !== message.trim()
            ? (props.detail ?? displayError())
            : undefined,
        severity: "error" as const,
      };
    },
    {
      equals: (previous, next) =>
        previous.message === next.message && previous.detail === next.detail,
    },
  );
  // The toast reads its action for presence and rendering; retain one DOM slot.
  const actions = (
    <div class="stack chat-error__actions">
      {props.reportIssue !== false ? <ReportIssueLink /> : undefined}
      {props.action}
    </div>
  );
  return (
    <ToastNotice
      class={props.class ? `chat-error ${props.class}` : "chat-error"}
      toast={toast()}
      action={actions}
      onDismiss={props.onDismiss}
      dismissLabel={t("chat.actions.dismissError")}
      detailAction={
        <CopyButton
          text={formatUiErrorDetails(props.detail ?? props.error)}
          idleLabel={t("chat.copyError")}
          bare
          iconFeedback
        />
      }
      detailLabel={t("chat.errorDetails")}
    />
  );
}

function ChatReplyErrorNotice(props: {
  error: ChatRunError;
  connected?: boolean;
  onRefresh?: () => void;
  onDismiss?: () => void;
}) {
  const app = useOptionalApplication();
  const busy = () => props.error.kind === "state_contention";
  const signIn = () => props.error.kind === "auth_refresh";
  const refreshHistory = () =>
    (busy() || props.error.summary.startsWith(SESSION_REFRESH_GUIDANCE)) && props.onRefresh;
  const message = createMemo(() =>
    formatUiErrorDetails(formatWebUiIconErrorText(props.error.summary)).trim(),
  );
  return (
    <div
      class={[
        "chat-error chat-error--reply chat-composer-neighbor-card",
        busy() ? "chat-composer-neighbor-card--warn" : "chat-composer-neighbor-card--danger",
      ]}
      onKeyDown={(event) => {
        if (event.key === "Escape" && props.onDismiss) {
          event.stopPropagation();
          props.onDismiss();
        }
      }}
    >
      <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
        <Icon name={busy() ? "alertTriangle" : "circleAlert"} />
      </span>
      <div class="app-toast__message" role={busy() ? "status" : "alert"}>
        {message()}
      </div>
      <div class="row chat-error__actions">
        <Show when={signIn() ? app : refreshHistory()}>
          <button
            type="button"
            class="btn btn--sm chat-error__refresh"
            disabled={!signIn() && !props.connected}
            onClick={() =>
              signIn() ? openModelProviderSettings(app, props.error.provider) : props.onRefresh?.()
            }
          >
            {t(
              signIn()
                ? "chat.recovery.openModels"
                : busy()
                  ? "chat.checkStatus"
                  : "common.refresh",
            )}
          </button>
        </Show>
        <Show when={props.onDismiss}>
          <button
            type="button"
            class="chat-error__dismiss app-toast__dismiss"
            aria-label={t("chat.actions.dismissError")}
            onClick={() => props.onDismiss?.()}
          >
            <Icon name="x" />
          </button>
        </Show>
      </div>
    </div>
  );
}

export function ChatTopbarNoticesContent(props: ChatViewNoticesProps) {
  return (
    <>
      {renderDiskSpaceNotice(props.diskSpace)}
      {renderWorkerRuntimeInstallNotice(props.workerRuntimeInstall)}
      <Show when={props.error}>
        {(error) => (
          <ChatErrorNotice
            error={error()}
            detail={props.errorDetail === EXPECTED_CHAT_REFUSAL ? undefined : props.errorDetail}
            reportIssue={props.errorDetail !== EXPECTED_CHAT_REFUSAL}
            onDismiss={props.onDismissError}
          />
        )}
      </Show>
    </>
  );
}

export function ChatComposerNoticesContent(props: ChatComposerNoticesProps) {
  const hasTranscriptFailure = () =>
    Boolean(
      props.runError?.runId &&
      props.messages.some(
        (message) =>
          readRunFailureNotice(message, { audience: "desktop" })?.runId === props.runError?.runId,
      ),
    );
  const usageLimit = (): "business" | "consumer" | undefined =>
    props.runError?.kind === "chatgpt_business_usage_limit"
      ? "business"
      : props.runError?.kind === "chatgpt_consumer_usage_limit"
        ? "consumer"
        : undefined;
  const refresh = (
    <Show when={props.onRefresh}>
      <button
        class="btn btn--sm chat-error__refresh"
        type="button"
        disabled={!props.connected}
        onClick={() => props.onRefresh?.()}
      >
        {t("common.refresh")}
      </button>
    </Show>
  );
  return (
    <>
      <Show when={props.nativeRecovery?.key} keyed>
        <NativeRecoveryNotice resume={props.nativeRecovery?.resume} />
      </Show>
      <Show when={props.providerPolicyNotice}>
        {(notice) => <ProviderPolicyNoticeView notice={notice()} />}
      </Show>
      <Show when={usageLimit()}>
        {(kind) => (
          <For each={[`${props.sessionKey}:${props.runError?.runId}:${kind()}`]}>
            {() => <ChatGPTUsageLimit kind={kind()} presented={props.presented ?? true} />}
          </For>
        )}
      </Show>
      <Show when={!hasTranscriptFailure() && !usageLimit() && props.runError}>
        {(error) => (
          <Show
            when={error().kind !== "stop"}
            fallback={
              <ChatErrorNotice
                class={COMPOSER_ERROR_CARD}
                error={error().summary}
                action={refresh}
                onDismiss={props.onDismissRunError}
              />
            }
          >
            <ChatReplyErrorNotice
              error={error()}
              connected={props.connected}
              onRefresh={props.onRefresh}
              onDismiss={props.onDismissRunError}
            />
          </Show>
        )}
      </Show>
      <Show when={props.workspaceConflict}>
        <WorkspaceConflictNotice
          conflict={props.workspaceConflict ?? undefined}
          onDismiss={props.onDismissWorkspaceConflict}
        />
      </Show>
    </>
  );
}

function ProviderPolicyNoticeView(props: { notice: ProviderPolicyNotice }) {
  const blocked = () => props.notice.state === "blocked" || props.notice.state === "unavailable";
  const model = () => props.notice.fallbackModel ?? props.notice.model;
  const namesModel = () => props.notice.state !== "buffering" && props.notice.state !== "blocked";
  const body = () =>
    namesModel() && !model()
      ? t("chat.providerPolicy.fallbackUnknownBody")
      : t(`chat.providerPolicy.${props.notice.state}Body`, { model: model() ?? "" });
  return (
    <StatusNotice
      class="chat-provider-policy-notice"
      tone={blocked() ? "danger" : "warn"}
      title={t(`chat.providerPolicy.${props.notice.state}Title`)}
      body={body()}
    />
  );
}

export function ChatPlacementStartupNotice(props: {
  status: ApplicationPlacementStartupStatus | null | undefined;
  messages: readonly unknown[];
  connected?: boolean;
  onRetry?: () => void;
  onDiscard?: () => void;
}) {
  const statusError = () => props.status?.error ?? t("newSession.createFailed");
  const error = () => t("newSession.placementStartFailed", { error: statusError() });
  const displayStatusError = () => formatWebUiIconErrorText(statusError());
  const displayError = () => t("newSession.placementStartFailed", { error: displayStatusError() });
  // History can own the bubble before startup observes its receipt. Keep the
  // notice actions reachable when transcript deduplication hides the row.
  const hasInlineTurn = () => {
    const initialTurn = props.status?.initialTurn;
    return initialTurn && !findChatSubmissionMessage(props.messages, initialTurn.sendRunId, true);
  };
  return (
    <>
      <Show
        when={
          props.status?.phase !== "failed" &&
          !hasInlineTurn() &&
          isChatSendReconnecting(props.status?.initialTurn?.sendState, props.connected) &&
          props.status?.initialTurn
        }
      >
        {(turn) => (
          <div class="chat-composer-neighbor-card chat-composer-neighbor-card--info" role="status">
            <span class="chat-composer-neighbor-card__icon" aria-hidden="true">
              <Icon name="info" />
            </span>
            <div class="chat-composer-neighbor-card__copy">
              <ChatSendStatus
                status={{
                  id: turn().id,
                  state: "waiting-reconnect",
                  error: turn().sendError,
                }}
                actions={{
                  connected: props.connected,
                  queuedMessageAction: { id: turn().id, onDiscard: props.onDiscard },
                }}
              />
            </div>
          </div>
        )}
      </Show>
      <Show when={props.status?.phase === "failed"}>
        <ChatErrorNotice
          class={COMPOSER_ERROR_CARD}
          error={error()}
          action={
            <Show
              when={props.status?.discardAndReload}
              fallback={
                <span class="row">
                  <Show when={props.status?.retryable && props.onRetry && !hasInlineTurn()}>
                    <button
                      class="app-toast__action"
                      type="button"
                      onClick={() => props.onRetry?.()}
                    >
                      {t("common.retry")}
                    </button>
                  </Show>
                  <Show when={props.onDiscard && !hasInlineTurn()}>
                    <button
                      class="app-toast__action"
                      type="button"
                      title={t("chat.queue.discardPendingMessage")}
                      onClick={() => props.onDiscard?.()}
                    >
                      {t("chat.queue.discard")}
                    </button>
                  </Show>
                </span>
              }
            >
              <button
                class="app-toast__action app-toast__action--primary chat-error__discard"
                type="button"
                onClick={() => props.status?.discardAndReload?.()}
              >
                {t("newSession.discardUnsavedAndReload")}
              </button>
            </Show>
          }
          displayError={displayError()}
          summary={props.status?.discardAndReload ? displayError() : t("chat.errorStartSummary")}
        />
      </Show>
    </>
  );
}
