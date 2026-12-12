import { createSignal, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { PendingSteer } from "../chat-pending-inputs.ts";
import { describePendingSteerWait, isChatSendReconnecting } from "../chat-send-presentation.ts";
import type { readPendingSendStatus } from "../chat-thread-items.ts";

registerEnglishCatalog(registerChatComposerEnglish);
registerEnglishCatalog(registerChatSessionEnglish);

export type ChatSendStatusActions = {
  onSteerNow?: (runId: string) => void;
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
          title={props.kind === "discard" ? t("chat.queue.discardPendingMessage") : undefined}
          onClick={(event: MouseEvent) => {
            // Chromium may retarget click 2 to the next row after removal.
            if (props.kind === "retry" || event.detail <= 1) {
              props.callback?.(props.id);
            }
          }}
        >
          {props.kind === "retry"
            ? (props.label ?? t("chat.queue.retry"))
            : t("chat.queue.discard")}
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
  const retry = () =>
    needsReview() ? (action()?.onAction ?? props.actions.onRetryQueuedMessage) : undefined;
  const discard = () =>
    needsReview() || reconnecting() || props.status?.state === "submitting"
      ? action()
        ? action()?.onDiscard
        : props.actions.onDiscardQueuedMessage
      : undefined;
  const label = (state: NonNullable<SendStatus>["state"]) => {
    switch (state) {
      case "failed":
        return t("chat.queue.notSent");
      case "held":
        return t("chat.queue.states.needsReview");
      case "waiting-model":
        return t("chat.queue.states.applyingSettings");
      case "submitting":
      case "waiting-idle":
        return t("chat.queue.states.waitingToSend");
      case "waiting-reconnect":
        return t(
          reconnecting()
            ? "chat.queue.states.waitingForReconnect"
            : "chat.queue.states.waitingToSend",
        );
      case "sending":
        return t(
          action()?.waitingForPlacement
            ? "chat.queue.states.waitingToSend"
            : "chat.queue.states.sending",
        );
    }
    return state satisfies never;
  };
  return (
    <Show
      when={
        (slow() || needsReview() || reconnecting() || props.status?.state === "waiting-model") &&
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
            <span role="status" aria-live={status().state === "waiting-model" ? "off" : undefined}>
              {label(status().state)}
            </span>
          </span>
          <SendStatusAction
            kind="retry"
            id={status().id}
            callback={retry()}
            label={action()?.label}
          />
          <SendStatusAction kind="discard" id={status().id} callback={discard()} />
        </span>
      )}
    </Show>
  );
}

export function ChatSteerNow(props: { input?: PendingSteer; onSend?: (runId: string) => void }) {
  // One row speaks for every waiting steer: Send now when the viewer can use it,
  // otherwise Steering… on the newest.
  const sendNow = () => Boolean(props.onSend && props.input?.sendNow);
  const label = () => props.input?.newest && !(props.onSend && props.input.deferToSendNow);
  const queued = () => props.input?.queued && t("chat.queue.states.followup");
  return (
    <Show when={(sendNow() || label()) && props.input?.steerNow}>
      {(steerNow) => (
        <div class="chat-steer-now chat-message-source chat-send-status__part">
          {sendNow() && queued() ? <span role="status">{queued()}</span> : null}
          {sendNow() ? (
            <button
              class="chat-send-status__action"
              type="button"
              onClick={() => props.onSend?.(props.input!.runId!)}
            >
              {t("chat.pendingInputs.sendNow")}
            </button>
          ) : (
            <span
              role="status"
              title={queued() || describePendingSteerWait(steerNow())}
              aria-label={queued() || describePendingSteerWait(steerNow())}
            >
              {queued() || t("chat.pendingInputs.steering")}
            </span>
          )}
        </div>
      )}
    </Show>
  );
}

/** Earlier undelivered steers keep a delivered message's action-row space for their steer row. */
export function ChatSteerRow(props: { input?: PendingSteer; onSend?: (runId: string) => void }) {
  return (
    <Show when={props.input}>
      <div class="chat-message-actions-row chat-message-actions-row--steer">
        <ChatSteerNow input={props.input} onSend={props.onSend} />
      </div>
    </Show>
  );
}
