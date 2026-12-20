import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, For, Show } from "solid-js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../../../../../src/shared/transcript-only-openclaw-assistant.js";
import { MarkdownHtml } from "../../../components/solid/markdown-html.tsx";
import { registerChatNoticeContentEnglish } from "../../../i18n/locales/en-chat-notice-content.ts";
import {
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "../../../lib/chat/history-message-identity.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readSessionMethodAccess } from "../../../lib/session-method-access.ts";
import { canOpenModelProviderSettings } from "../../model-providers/settings-action-access.ts";
import { assistantMessageCanOwnTurnActions } from "../chat-assistant-reply.ts";
import { normalizeChatSendAck } from "../chat-send-ack.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";
import { ChatSubagentCompletion } from "./chat-subagent-completion.tsx";
import "./chat-saved-task-results.css";

registerEnglishCatalog(registerChatNoticeContentEnglish);

const REASON_KEYS = {
  usage_limit: "savedTaskUsage",
  billing: "savedTaskBilling",
  busy: "savedTaskBusy",
  sign_in: "savedTaskSignIn",
  unknown: "savedTaskUnknown",
} as const;

export function ChatSavedTaskResults(props: ChatNoticeProps) {
  const app = useOptionalApplication();
  const [sending, setSending] = createSignal(false);
  const [accepted, setAccepted] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let submitting = false;
  let retryAbortedAttempt: string | undefined;
  const saved = () => props.item.savedTaskResults!;
  const agentId = () => props.recovery?.fullMessageAgentId ?? props.recovery?.currentAgentId;
  const names = () =>
    saved()
      .tasks.map((task) => task.label)
      .join(", ");
  const continued = createMemo(() => {
    if (accepted()) {
      return true;
    }
    const messages = props.recovery?.messages ?? [];
    const laterRuns = new Set(
      messages.flatMap((message) => {
        const raw = asOptionalRecord(message);
        const provenance = asOptionalRecord(raw?.provenance);
        if (
          provenance?.kind === "internal_system" &&
          provenance.sourceTool === "subagent_results_resume"
        ) {
          return [];
        }
        const runId = userTurnRunId(message);
        return runId && typeof raw?.timestamp === "number" && raw.timestamp > props.item.timestamp
          ? [runId]
          : [];
      }),
    );
    return messages.some((message) => {
      const raw = asOptionalRecord(message);
      const provenance = asOptionalRecord(raw?.provenance);
      if (raw?.role === "user" && provenance?.kind === "internal_system") {
        return (
          provenance.sourceTool === "subagent_results_resume" && provenance.runId === saved().id
        );
      }
      return (
        raw?.role === "assistant" &&
        laterRuns.has(readChatThreadMessageIdentity(message)?.runId ?? "") &&
        assistantMessageCanOwnTurnActions(message, true) &&
        !isTranscriptOnlyOpenClawAssistantMessage(message) &&
        typeof raw.timestamp === "number" &&
        raw.timestamp > props.item.timestamp
      );
    });
  });
  const current = () =>
    Boolean(
      props.presented !== false &&
      props.allowTextRecovery !== false &&
      props.recovery?.connected &&
      props.recovery.sessionKey &&
      agentId() &&
      (props.recovery.historyState?.currentSessionId ??
        props.recovery.selectedSession?.sessionId) === saved().sessionId,
    );
  const hasPendingResults = () => saved().tasks.some((task) => !task.stopped);
  const canContinue = () =>
    current() &&
    hasPendingResults() &&
    !props.recovery?.runActive &&
    !saved().tasks.some((task) => task.question) &&
    app &&
    readSessionMethodAccess(app.gateway.snapshot, {
      method: "chat.tasks.resume",
      params: { sessionKey: props.recovery!.sessionKey, agentId: agentId() },
      sessionScope: true,
    }).allowed;
  const openModels = () =>
    current() &&
    hasPendingResults() &&
    app &&
    canOpenModelProviderSettings(app.gateway.snapshot) &&
    ["sign_in", "billing", "usage_limit"].includes(saved().reason);
  const resume = async () => {
    const client = app?.gateway.snapshot.client;
    if (!client || !canContinue() || submitting) {
      return;
    }
    const identity = saved();
    const key = props.recovery!.sessionKey;
    submitting = true;
    setSending(true);
    setError(undefined);
    try {
      const result = await client.request<{ status?: string; runId?: string }>(
        "chat.tasks.resume",
        {
          sessionKey: key,
          agentId: agentId(),
          sessionId: identity.sessionId,
          statusId: identity.id,
          ...(retryAbortedAttempt ? { retryAbortedAttempt } : {}),
        },
      );
      if (saved() === identity && props.recovery?.sessionKey === key) {
        retryAbortedAttempt = normalizeChatSendAck(result, result.runId ?? "").retryAbortedAttempt;
        if (["started", "accepted", "in_flight", "completed", "ok"].includes(result.status ?? "")) {
          setAccepted(true);
        } else {
          setError(t("chat.systemNotice.savedTaskNotContinued"));
        }
      }
    } catch (cause) {
      if (saved() === identity && props.recovery?.sessionKey === key) {
        setError(formatUiError(cause));
      }
    } finally {
      submitting = false;
      setSending(false);
    }
  };
  return (
    <Show when={!continued()}>
      <div class="chat-saved-task-results" data-chat-row-key={props.item.key} role="status">
        <For each={saved().tasks} keyed={(task) => task.runId}>
          {(task) => (
            <div class="chat-saved-task-results__task">
              <ChatSubagentCompletion
                completions={[
                  { ...task(), ...(task().stopped ? { outcome: "killed" as const } : {}) },
                ]}
                resultState={task().stopped ? undefined : task().question ? "waiting" : "saved"}
              />
              <Show when={task().question}>
                {(question) => (
                  <MarkdownHtml
                    class="chat-text"
                    markdown={question()}
                    options={{ codeBlockChrome: "none" }}
                  />
                )}
              </Show>
              <Show when={task().canOpen && props.recovery?.onOpenSubagent}>
                <button
                  type="button"
                  class="btn btn--sm"
                  onClick={() => props.recovery?.onOpenSubagent?.(task().sessionKey!)}
                >
                  {t("chat.systemNotice.savedTaskView")}
                </button>
              </Show>
            </div>
          )}
        </For>
        <Show when={hasPendingResults() && !saved().tasks.some((task) => task.question)}>
          <p class="chat-saved-task-results__reason">
            {t("chat.systemNotice." + REASON_KEYS[saved().reason])}
          </p>
        </Show>
        <Show when={error()}>
          <p class="chat-saved-task-results__error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="chat-saved-task-results__actions">
          <Show when={openModels()}>
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => {
                if (openModels() && agentId()) {
                  app!.settingsAgentSelection.set(agentId()!);
                  app!.navigate("model-providers");
                }
              }}
            >
              {t("chat.recovery.openModels")}
            </button>
          </Show>
          <Show when={canContinue()}>
            <button
              type="button"
              class="btn btn--sm"
              disabled={sending()}
              aria-label={t("chat.systemNotice.savedTaskContinueLabel", { names: names() })}
              onClick={() => void resume()}
            >
              {t(
                sending()
                  ? "chat.systemNotice.savedTaskContinuing"
                  : "chat.systemNotice.savedTaskContinue",
              )}
            </button>
          </Show>
        </div>
      </div>
    </Show>
  );
}
