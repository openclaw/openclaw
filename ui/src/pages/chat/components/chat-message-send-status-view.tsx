import { createSignal, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { PendingSteer } from "../chat-pending-inputs.ts";
import { chatQueueRetryAction, isChatSendReconnecting } from "../chat-send-presentation.ts";
import type { readPendingSendStatus } from "../chat-thread-items.ts";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

export type ChatSendStatusActions = {
  onSteerNow?: (runId: string) => void;
  connected?: boolean;
  onRetryQueuedMessage?: (id: string) => void;
  editingQueuedMessageId?: string | null;
  failedMessageEdit?: {
    ids: ReadonlySet<string>;
    onEdit: (id: string, source: "transcript") => void;
  };
  retryPositions?: ReadonlyMap<string, number>;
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

export function ChatSendStatus(props: {
  status: SendStatus;
  steering?: boolean;
  actions: ChatSendStatusActions;
}) {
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
  const discard = () =>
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
  const retry = () => props.status && chatQueueRetryAction(props.status, props.actions);
  const button = (
    kind: "retry" | "edit" | "discard",
    callback: () => ((id: string) => void) | null | undefined,
  ) => {
    const label = () => (kind === "retry" ? action()?.label : undefined);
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
            title={kind === "discard" ? t("chat.queue.discardPendingMessage") : undefined}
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
    <Show when={(slow() || needsReview() || reconnecting()) && props.status}>
      {(status) => (
        <span
          class="chat-send-status"
          title={status().error ?? undefined}
          data-send-state={status().state}
        >
          <Show when={!props.steering}>
            <span class="chat-send-status__part">
              <span role="status">{label(status().state)}</span>
            </span>
          </Show>
          {button("retry", retry)}
          {button("edit", edit)}
          {button("discard", discard)}
        </span>
      )}
    </Show>
  );
}

type ChatSteerProps = {
  steering?: boolean;
  input?: PendingSteer;
  onSend?: (runId: string) => void;
};

export function ChatSteerNow(props: ChatSteerProps) {
  const sendNow = () => Boolean(props.input?.sendNow && props.onSend);
  return (
    <Show when={props.steering || sendNow()}>
      <div class="chat-steer-now chat-message-source chat-send-status__part">
        <Show when={props.steering}>
          <span class="chat-steer-now__label">{t("chat.pendingInputs.steering")}</span>
        </Show>
        <Show when={props.steering && sendNow()}>
          <span aria-hidden="true">{"·"}</span>
        </Show>
        <Show when={sendNow()}>
          <button
            class="chat-send-status__action"
            type="button"
            onClick={() => props.onSend?.(props.input!.runId!)}
          >
            {t("chat.pendingInputs.sendNow")}
          </button>
        </Show>
      </div>
    </Show>
  );
}

export function ChatSteerRow(props: ChatSteerProps) {
  return (
    <Show when={props.steering || (props.input?.sendNow && props.onSend)}>
      <div class="chat-message-actions-row chat-message-actions-row--steer">
        <ChatSteerNow steering={props.steering} input={props.input} onSend={props.onSend} />
      </div>
    </Show>
  );
}
