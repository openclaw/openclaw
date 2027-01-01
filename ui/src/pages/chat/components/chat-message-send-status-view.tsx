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
            props.kind === "discard"
              ? (props.label ?? t("chat.queue.discardPendingMessage"))
              : undefined
          }
          onClick={(event: MouseEvent) => {
            if (props.kind === "retry" || event.detail <= 1) {
              props.callback?.(props.id);
            }
          }}
        >
          {props.kind === "retry"
            ? (props.label ?? t("chat.queue.retry"))
            : (props.label ?? t("chat.queue.discard"))}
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
    needsReview() && props.status?.savedRecording !== "local"
      ? (action()?.onAction ?? props.actions.onRetryQueuedMessage)
      : undefined;
  const discard = () =>
    !restoring() && (needsReview() || reconnecting() || props.status?.state === "submitting")
      ? action()
        ? action()?.onDiscard
        : props.actions.onDiscardQueuedMessage
      : undefined;
  const label = (state: NonNullable<SendStatus>["state"]) => {
    if (restoring()) {
      return t("connection.restoring");
    }
    if (state === "failed") {
      return props.status?.savedRecording
        ? t("chat.queue.savedRecording")
        : t("chat.queue.notSent");
    }
    if (state === "held") {
      return t("chat.queue.states.needsReview");
    }
    return t(
      reconnecting() ? "chat.queue.states.waitingForReconnect" : "chat.queue.states.waitingToSend",
    );
  };
  return (
    <Show when={(slow() || needsReview() || reconnecting()) && props.status}>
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
            callback={retry()}
            label={status().savedRecording ? t("chat.queue.sendRecording") : action()?.label}
          />
          <SendStatusAction
            kind="discard"
            id={status().id}
            callback={discard()}
            label={status().savedRecording ? t("common.delete") : undefined}
          />
        </span>
      )}
    </Show>
  );
}
