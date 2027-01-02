import { createSignal, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import {
  chatQueueRetryAction,
  isChatSendReconnecting,
  type ChatQueueRetryActions,
} from "../chat-send-presentation.ts";
import type { readPendingSendStatus } from "../chat-thread-items.ts";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

export type ChatSendStatusActions = ChatQueueRetryActions & {
  connected?: boolean;
  failedMessageEdit?: {
    ids: ReadonlySet<string>;
    onEdit: (id: string, source: "transcript") => void;
  };
  retryPositions?: ReadonlyMap<string, number>;
  onDiscardQueuedMessage?: (id: string) => void;
  onSteerNow?: (runId: string) => void;
};

type SendStatus = ReturnType<typeof readPendingSendStatus>;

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
  const steering = () => props.status?.state === "steering";
  const nonSteering = () =>
    props.status && props.status.state !== "steering"
      ? { ...props.status, state: props.status.state }
      : undefined;
  const needsReview = () => props.status?.state === "failed" || props.status?.state === "held";
  const reconnecting = () => isChatSendReconnecting(nonSteering()?.state, props.actions.connected);
  const restoring = () =>
    !steering() && props.actions.connected === true && props.status?.reconciling;
  const discard = () =>
    !steering() &&
    props.status?.id !== props.actions.editingQueuedMessageId &&
    !restoring() &&
    (needsReview() || reconnecting() || props.status?.state === "submitting")
      ? action()
        ? action()?.onDiscard
        : props.actions.onDiscardQueuedMessage
      : undefined;
  const edit = () => {
    const status = props.status;
    const editor = props.actions.failedMessageEdit;
    return status?.state === "failed" && !action() && editor?.ids.has(status.id)
      ? (id: string) => editor.onEdit(id, "transcript")
      : undefined;
  };
  const retry = () => {
    const status = nonSteering();
    return status ? chatQueueRetryAction(status, props.actions) : undefined;
  };
  const steerNowRunId = () =>
    steering() && props.status?.sendNow && props.actions.onSteerNow
      ? props.status.steeringRunId
      : undefined;
  const button = (
    kind: "retry" | "edit" | "discard",
    callback: () => ((id: string) => void) | null | undefined,
  ) => {
    const label = () => {
      if (kind === "retry") {
        return props.status?.savedRecording ? t("chat.queue.sendRecording") : action()?.label;
      }
      return kind === "discard" && props.status?.savedRecording ? t("common.delete") : undefined;
    };
    const accessibleName = () => {
      if (kind === "discard") {
        return undefined;
      }
      const name =
        label() ??
        t(kind === "edit" ? "chat.queue.editUnsentMessage" : "chat.queue.retryQueuedMessage");
      const positions = props.actions.retryPositions;
      const position = props.status && positions?.get(props.status.id);
      return position && positions && positions.size > 1
        ? t("chat.queue.retryQueuedMessageAt", {
            action: name,
            position: String(position),
            count: String(positions.size),
          })
        : name;
    };
    return (
      <Show when={callback()}>
        <span class="chat-send-status__part">
          <span aria-hidden="true">{"·"}</span>
          <button
            class={["chat-send-status__action", `chat-send-status__${kind}`]}
            type="button"
            aria-label={accessibleName()}
            title={
              kind === "discard" ? (label() ?? t("chat.queue.discardPendingMessage")) : undefined
            }
            onClick={(event: MouseEvent) => {
              if (props.status && (kind === "retry" || event.detail <= 1)) {
                callback()?.(props.status.id);
              }
            }}
          >
            {label() ?? t(`chat.queue.${kind}`)}
          </button>
        </span>
      </Show>
    );
  };
  const label = (state: NonNullable<SendStatus>["state"]) => {
    if (state === "steering") {
      return t("chat.pendingInputs.steering");
    }
    if (restoring()) {
      return props.status?.reconciling === "admission"
        ? t("chat.queue.states.waitingForConfirmation")
        : t("connection.restoring");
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
    <Show
      when={
        (steering() || slow() || needsReview() || reconnecting() || restoring() === "admission") &&
        props.status
      }
    >
      {(status) => (
        <span
          class="chat-send-status"
          title={status().error ?? undefined}
          data-send-state={status().state}
        >
          <span class="chat-send-status__part">
            <span role="status">{label(status().state)}</span>
          </span>
          <Show when={steerNowRunId()}>
            {(runId) => (
              <span class="chat-send-status__part">
                <span aria-hidden="true">{"·"}</span>
                <button
                  class="chat-send-status__action"
                  type="button"
                  onClick={() => props.actions.onSteerNow?.(runId())}
                >
                  {t("chat.pendingInputs.sendNow")}
                </button>
              </span>
            )}
          </Show>
          {button("retry", retry)}
          {button("edit", edit)}
          {button("discard", discard)}
        </span>
      )}
    </Show>
  );
}
