import { createSignal, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import { isChatSendReconnecting } from "../chat-send-presentation.ts";
import type { readPendingSendStatus } from "../chat-thread-items.ts";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

export type ChatSendStatusActions = {
  connected?: boolean;
  onRetryQueuedMessage?: (id: string) => void;
  onDiscardQueuedMessage?: (id: string) => void;
  queuedMessageAction?: {
    id: string;
    label?: string;
    waitingForPlacement?: boolean;
    onAction?: () => void;
    onDiscard?: () => void;
  };
};

type SendStatus = ReturnType<typeof readPendingSendStatus>;

function SendStatusAction(props: {
  kind: "retry" | "discard";
  id: string;
  callback?: (id: string) => void;
  label?: string;
}) {
  return (
    <Show when={props.callback}>
      <span class="chat-send-status__part">
        <span aria-hidden="true">{"·"}</span>
        <button
          class={["chat-send-status__action", `chat-send-status__${props.kind}`]}
          type="button"
          aria-label={
            props.kind === "retry" ? (props.label ?? t("chat.queue.retryQueuedMessage")) : undefined
          }
          title={
            props.kind === "discard" && !props.label
              ? t("chat.queue.discardPendingMessage")
              : undefined
          }
          onClick={(event: MouseEvent) => {
            if (props.kind === "retry" || event.detail <= 1) {
              props.callback?.(props.id);
            }
          }}
        >
          {props.label ?? t(props.kind === "retry" ? "chat.queue.retry" : "chat.queue.discard")}
        </button>
      </span>
    </Show>
  );
}

export function ChatSendStatus(props: { status: SendStatus; actions: ChatSendStatusActions }) {
  const action = () =>
    props.actions.queuedMessageAction?.id === props.status?.id
      ? props.actions.queuedMessageAction
      : undefined;
  const [slow, setSlow] = createSignal(false);
  createTimeout(
    () => setSlow(true),
    () => 350,
  );
  const needsReview = () => props.status?.state === "failed" || props.status?.state === "held";
  const reconnecting = () => isChatSendReconnecting(props.status?.state, props.actions.connected);
  const restoring = () => props.actions.connected === true && props.status?.reconciling;
  const retry = () =>
    needsReview() ? (action()?.onAction ?? props.actions.onRetryQueuedMessage) : undefined;
  const discard = () =>
    !restoring() && (needsReview() || reconnecting() || props.status?.state === "submitting")
      ? action()
        ? action()?.onDiscard
        : props.actions.onDiscardQueuedMessage
      : undefined;
  const recording = () => props.status?.recording;
  const label = (state: NonNullable<SendStatus>["state"]) => {
    if (recording() === "unsaved") {
      return t("chat.queue.unsavedRecording");
    }
    if (recording() === "local") {
      return t("chat.queue.savedRecording");
    }
    if (recording() === "refused" || recording() === "rejected") {
      return t("chat.queue.notSent");
    }
    if (recording()) {
      return t(
        props.actions.connected === false
          ? "chat.queue.waitingRecording"
          : "chat.queue.sendingRecording",
      );
    }
    if (restoring()) {
      return t("connection.restoring");
    }
    if (state === "failed") {
      return t("chat.queue.notSent");
    }
    if (state === "held") {
      return t("chat.queue.states.needsReview");
    }
    return t(
      reconnecting() ? "chat.queue.states.waitingForReconnect" : "chat.queue.states.waitingToSend",
    );
  };
  return (
    <Show when={(recording() || slow() || needsReview() || reconnecting()) && props.status}>
      {(status) => (
        <span
          class="chat-send-status"
          title={status().error ?? undefined}
          data-send-state={status().state}
        >
          <span class="chat-send-status__part">
            <span role="status">{label(status().state)}</span>
          </span>
          <SendStatusAction
            kind="retry"
            id={status().id}
            callback={
              recording()
                ? recording() === "refused"
                  ? props.actions.onRetryQueuedMessage
                  : undefined
                : retry()
            }
            label={action()?.label}
          />
          <Show when={status().recordingDownload}>
            {(clip) => (
              <span class="chat-send-status__part">
                <span aria-hidden="true">{"·"}</span>
                <a class="chat-send-status__action" href={clip().href} download={clip().name}>
                  {t("chat.attachments.download")}
                </a>
              </span>
            )}
          </Show>
          <SendStatusAction
            kind="discard"
            id={status().id}
            callback={
              recording()
                ? recording() === "local" || recording() === "rejected"
                  ? props.actions.onDiscardQueuedMessage
                  : undefined
                : discard()
            }
            label={recording() ? t("chat.queue.deleteRecording") : undefined}
          />
        </span>
      )}
    </Show>
  );
}
