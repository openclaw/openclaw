import { For, createMemo, createSignal, createUniqueId, onSettled } from "solid-js";
import "../../../styles/chat/composer-queue-content.css";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu, type MenuHandle, type MenuItem } from "../../../components/solid/menu.tsx";
import { StrokeIcon } from "../../../components/solid/stroke-icon.tsx";
import "../../../components/tooltip.ts";
import { registerChatQueueBlockedEnglish } from "../../../i18n/locales/en-chat-queue-blocked.ts";
import { keepMobileReturnNative } from "../../../lib/browser-platform.ts";
import {
  chatQueueMovableSegments,
  isMovableChatQueueItem,
  isMovableGatewayQueueItem,
  isFollowUpQueueMode,
} from "../../../lib/chat/chat-queue-order.ts";
import type {
  ChatQueueItem,
  ChatQueueDisplayItem,
  HumanMention,
} from "../../../lib/chat/chat-types.ts";
import { updateHumanMentions, type HumanMentionInput } from "../../../lib/chat/human-mentions.ts";
import { formatSenderLabel } from "../../../lib/chat/sender-label.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import {
  clearCompositionEnd,
  isComposingKeyboardEvent,
  recordCompositionEnd,
} from "../../../lib/ime.ts";
import { connectedElementRef, elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { liveValue } from "../../../lib/reactive/live-value.ts";
import { getChatAttachmentPreviewUrl } from "../attachment-payload-store.ts";
import { mutateChatPendingInput } from "../chat-pending-inputs.ts";
import { isQueuedSendInlineState, shouldRenderQueuedSendInThread } from "../chat-progress.ts";
import { clearChatQueue, resumeChatQueue } from "../chat-queue-controls.ts";
import { isSteerableQueuedMessage } from "../chat-queue.ts";
import type { ChatQueueControlHost } from "../chat-send-contract.ts";
import {
  describeChatQueueAttachmentLabels,
  isChatSendReconnecting,
} from "../chat-send-presentation.ts";
import { activeQueuedMessageEdit, type QueuedMessageEdit } from "../queued-message-edit.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { matchesSendShortcut } from "./chat-composer-keydown.ts";
import { ChatQueueCopyAction } from "./chat-composer-queue-copy.tsx";
import { QueueMessageText } from "./chat-composer-queue-text.tsx";
import type { ChatComposerProps, ChatQueueControls } from "./chat-composer-types.ts";

registerEnglishCatalog(registerChatQueueBlockedEnglish);

type ChatQueueProps = ChatQueueControls & {
  queue: ChatQueueItem[];
  displayQueue?: ChatQueueDisplayItem[];
  connected?: boolean;
  offline?: boolean;
  canRemoveServerQueued?: boolean;
  disabledReasonId?: string;
  onQueueRetry?: (id: string) => void;
  onQueueSteer?: (id: string) => void;
  onSteerNow?: (runId: string) => void;
  availability?: Pick<
    ChatComposerProps,
    "canSend" | "connected" | "disabledReason" | "providerPaused" | "submitDisabledReason"
  >;
  onQueueMove?: (id: string, targetId: string) => void;
  pausedQueueIds?: ReadonlySet<string>;
  hiddenPausedCount?: number;
  sendShortcut?: ChatComposerProps["sendShortcut"];
  onQueueRemove: (id: string) => void;
};

type ChatQueueReorder = {
  segments: readonly (readonly string[])[];
  offered: boolean;
};

const DRAG_MIME = "application/x-openclaw-queued-message";
const DRAG_OVER_CLASS = "chat-queue__item--drop-target";
const KEYBOARD_EDIT_FOCUS_ATTRIBUTE = "data-edit-keyboard-focus";
const QUEUE_ROW_CONTROL_SELECTOR = "a, button, input, select, textarea";
const QUEUE_DRAG_SCROLL_EDGE = 24;
const QUEUE_DRAG_SCROLL_MAX_SPEED = 12;
const queueMentionInputs = new WeakMap<HTMLTextAreaElement, HumanMentionInput>();
type QueueMentionHistory = {
  steps: { text: string; mentions: readonly HumanMention[] }[];
  at: number;
};
const queueMentionHistory = new WeakMap<HTMLTextAreaElement, QueueMentionHistory>();

function resetQueueMentionHistory(
  textarea: HTMLTextAreaElement,
  text: string,
  mentions: readonly HumanMention[],
): void {
  queueMentionHistory.set(textarea, { steps: [{ text, mentions }], at: 0 });
}

function replayQueueMentions(
  history: QueueMentionHistory,
  text: string,
  inputType: string | undefined,
): readonly HumanMention[] | undefined {
  const direction = inputType === "historyUndo" ? -1 : inputType === "historyRedo" ? 1 : 0;
  if (!direction) {
    return undefined;
  }
  for (let at = history.at + direction; at >= 0 && at < history.steps.length; at += direction) {
    if (history.steps[at]!.text === text) {
      history.at = at;
      return history.steps[at]!.mentions;
    }
  }
  return undefined;
}

function recordQueueMentions(
  history: QueueMentionHistory,
  text: string,
  mentions: readonly HumanMention[],
): void {
  history.steps.splice(history.at + 1);
  history.steps.push({ text, mentions });
  history.at = history.steps.length - 1;
}
function QueueWaitingIcon() {
  return (
    <StrokeIcon aria-hidden="true">
      <path d="M16 5H3" />
      <path d="M16 12H3" />
      <path d="M9 19H3" />
      <path d="m16 16-3 3 3 3" />
      <path d="M21 5v12a2 2 0 0 1-2 2h-6" />
    </StrokeIcon>
  );
}

let queueDragScroll: { container: HTMLElement; velocity: number; frame: number | null } | undefined;
const queueDoubleClickEditRows = new WeakSet<Element>();

function stopQueueDragAutoScroll(): void {
  if (queueDragScroll?.frame != null) {
    cancelAnimationFrame(queueDragScroll.frame);
  }
  queueDragScroll = undefined;
}

function runQueueDragAutoScroll(): void {
  const active = queueDragScroll;
  if (!active || active.velocity === 0) {
    return;
  }
  const previous = active.container.scrollTop;
  active.container.scrollTop += active.velocity;
  if (active.container.scrollTop === previous) {
    stopQueueDragAutoScroll();
    return;
  }
  active.frame = requestAnimationFrame(runQueueDragAutoScroll);
}

function updateQueueDragAutoScroll(container: HTMLElement, pointerY: number): void {
  const bounds = container.getBoundingClientRect();
  const edgeProximity = (distance: number) =>
    Math.min(QUEUE_DRAG_SCROLL_EDGE, Math.max(0, QUEUE_DRAG_SCROLL_EDGE - distance));
  const topProximity = edgeProximity(pointerY - bounds.top);
  const bottomProximity = edgeProximity(bounds.bottom - pointerY);
  const proximity = bottomProximity > 0 ? bottomProximity : -topProximity;
  const velocity = (proximity / QUEUE_DRAG_SCROLL_EDGE) * QUEUE_DRAG_SCROLL_MAX_SPEED;
  if (velocity === 0) {
    stopQueueDragAutoScroll();
    return;
  }
  if (queueDragScroll?.container === container) {
    queueDragScroll.velocity = velocity;
    if (queueDragScroll.frame == null) {
      queueDragScroll.frame = requestAnimationFrame(runQueueDragAutoScroll);
    }
    return;
  }
  stopQueueDragAutoScroll();
  queueDragScroll = {
    container,
    velocity,
    frame: requestAnimationFrame(runQueueDragAutoScroll),
  };
}

function markQueueEditFocus(row: Element | null, keyboard: boolean): void {
  row?.toggleAttribute(KEYBOARD_EDIT_FOCUS_ATTRIBUTE, keyboard);
}

function fitQueueEditInput(textarea: HTMLTextAreaElement): void {
  textarea.style.height = "auto";
  const maxHeight = Number.parseFloat(getComputedStyle(textarea).maxHeight) || 101;
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
  textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
}

function mountQueueEditInput(
  element: HTMLTextAreaElement,
  value: string,
  mentions: readonly HumanMention[] = [],
): void {
  element.value = value;
  resetQueueMentionHistory(element, value, mentions);
  queueMicrotask(() => {
    if (element.isConnected) {
      fitQueueEditInput(element);
      focusComposerInput(element);
      selectComposerInput(element, value.length, value.length);
    }
  });
}

function queueBlockedReason(availability: ChatQueueProps["availability"]) {
  return availability?.providerPaused
    ? t("chat.queue.resumeAfterReview")
    : (availability?.disabledReason ??
        availability?.submitDisabledReason ??
        t("chat.queue.resumeUnavailable"));
}

export function renderChatQueueSolid(props: ChatQueueProps) {
  const visibleQueue = createMemo(() => {
    const items: ChatQueueDisplayItem[] = (props.displayQueue ?? props.queue).filter(
      (item) =>
        !shouldRenderQueuedSendInThread(item) &&
        (item.waitingForInjection ||
          (item.sendState !== "submitting" && item.sendState !== "sending")),
    );
    const edit = props.queuedEdit;
    if (
      edit?.source &&
      edit.editingId === edit.source.id &&
      !items.some((item) => item.id === edit.editingId)
    ) {
      items.push(edit.source);
    }
    return items;
  });
  const reorder = createMemo<ChatQueueReorder>(() => {
    const visibleIds = new Set(visibleQueue().map((item) => item.id));
    return {
      segments: [
        ...chatQueueMovableSegments(
          visibleQueue().filter((item) => item.serverQueued),
          (item) => isMovableGatewayQueueItem(item) && item.id !== props.queuedEdit?.editingId,
        ),
        ...chatQueueMovableSegments(
          props.queue,
          (item) =>
            visibleIds.has(item.id) &&
            isMovableChatQueueItem(item) &&
            item.id !== props.queuedEdit?.editingId,
        ),
      ].map((rows) => rows.map((row) => row.id)),
      offered:
        visibleQueue().filter(
          (item) => isMovableChatQueueItem(item) || isMovableGatewayQueueItem(item),
        ).length > 1,
    };
  });
  const visiblePausedCount = createMemo(
    () => visibleQueue().filter((item) => item.paused || props.pausedQueueIds?.has(item.id)).length,
  );
  const pausedCount = () => visiblePausedCount() + (props.hiddenPausedCount ?? 0);
  const mixedPause = () => pausedCount() > 0 && visiblePausedCount() < visibleQueue().length;
  const [resumingId, setResumingId] = createSignal<string>();
  const resume = async () => {
    const id = visibleQueue().find((item) => props.pausedQueueIds?.has(item.id))?.id;
    setResumingId(id);
    try {
      await props.onQueueResume?.();
    } finally {
      setResumingId((current) => (current === id ? undefined : current));
    }
  };
  const globalState = createMemo(() => {
    const head = props.queue.find((item) => item.sendState !== "failed" || item.localCommandName);
    return head?.sendState === "held" && isQueuedSendInlineState(head)
      ? { label: t("chat.queue.states.blockedByReview"), tone: "warn" }
      : pausedCount() > 0
        ? {
            label: t(
              mixedPause()
                ? "chat.queue.states.somePausedByStop"
                : "chat.queue.states.pausedByStop",
              { count: String(pausedCount()) },
            ),
            tone: "paused",
          }
        : null;
  });
  const resumeBlockedReason = () =>
    props.availability?.canSend === false ? queueBlockedReason(props.availability) : undefined;
  let scrollRegion: HTMLDivElement | undefined;
  onSettled(() => () => {
    if (queueDragScroll?.container === scrollRegion) {
      stopQueueDragAutoScroll();
    }
  });
  return (
    <>
      {visibleQueue().length > 0 || pausedCount() > 0 ? (
        <div class="chat-queue">
          {globalState()?.tone === "paused" ? (
            <div class="chat-queue__paused" data-chat-queue-global-state="paused">
              <span class="chat-queue__leading">
                <Icon name="pause" />
              </span>
              <span class="chat-queue__paused-copy">
                <span class="chat-queue__paused-title">{globalState()!.label}</span>
                <span class="chat-queue__paused-reason">
                  {resumeBlockedReason() ?? t("chat.queue.states.pausedByStopReason")}
                </span>
              </span>
              <span class="chat-queue__actions">
                {props.onQueueClear && visiblePausedCount() > 0 ? (
                  <button
                    class={["chat-queue__action", "chat-queue__clear"]}
                    type="button"
                    aria-label={t("chat.queue.clearPausedQueue")}
                    onClick={() => props.onQueueClear?.()}
                  >
                    {t("chat.queue.clearPaused")}
                  </button>
                ) : null}
                {props.onQueueResume ? (
                  <button
                    class={["chat-queue__action", "chat-queue__resume"]}
                    type="button"
                    disabled={Boolean(resumeBlockedReason())}
                    aria-disabled={resumeBlockedReason() ? "true" : undefined}
                    title={resumeBlockedReason()}
                    onClick={() => void resume()}
                  >
                    <Icon name="play" />
                    <span>{t(mixedPause() ? "chat.queue.resumePaused" : "chat.queue.resume")}</span>
                  </button>
                ) : null}
              </span>
            </div>
          ) : globalState() ? (
            <div
              class="chat-queue__global-state"
              data-chat-queue-global-state={globalState()!.tone}
            >
              {globalState()!.label}
            </div>
          ) : resumingId() && visibleQueue().some((item) => item.id === resumingId()) ? (
            <div class="chat-queue__paused" data-chat-queue-global-state="resuming">
              <span class="chat-queue__leading">
                <Icon name="play" />
              </span>
              <span class="chat-queue__paused-title">{t("chat.queue.resuming")}</span>
            </div>
          ) : null}
          <div
            class="chat-queue__scroll"
            ref={(element) => {
              scrollRegion = element;
            }}
            data-scrollable={visibleQueue().length > 3 ? "true" : "false"}
            data-at-start="true"
            data-at-end={visibleQueue().length > 3 ? "false" : "true"}
            onDragOver={(event) => {
              if (event.dataTransfer?.types.includes(DRAG_MIME)) {
                updateQueueDragAutoScroll(event.currentTarget, event.clientY);
              }
            }}
            onDragLeave={(event) => {
              if (
                event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget)
              ) {
                return;
              }
              stopQueueDragAutoScroll();
            }}
            onDrop={stopQueueDragAutoScroll}
            onScroll={(event) => {
              const scroll = event.currentTarget;
              scroll.dataset.atStart = String(scroll.scrollTop <= 1);
              scroll.dataset.atEnd = String(
                scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1,
              );
            }}
          >
            <For
              each={visibleQueue()}
              keyed={(item) => item.sendRunId ?? item.pendingRunId ?? item.id}
            >
              {(item) => (
                <ChatQueueItem
                  item={item()}
                  controls={props}
                  reorder={reorder()}
                  mixedPause={mixedPause()}
                />
              )}
            </For>
          </div>
        </div>
      ) : null}
    </>
  );
}

function setDropTarget(event: DragEvent, active: boolean): void {
  const row = event.currentTarget;
  if (row instanceof HTMLElement) {
    row.classList.toggle(DRAG_OVER_CLASS, active);
  }
}

const ChatQueue = renderChatQueueSolid;

function bindQueueControls(
  state: ChatQueueControlHost,
  edit: QueuedMessageEdit | null,
  blocked: boolean,
): ChatQueueControls {
  return {
    onQueueCopy: (id) =>
      void mutateChatPendingInput(state, {
        kind: "copy",
        inputId: id.slice("pending-input:".length),
      }),
    onQueueResume: () => resumeChatQueue(state),
    onQueueClear: () => clearChatQueue(state),
    queuedEdit: {
      editingId: edit?.id ?? null,
      blocked,
      editingText: edit?.draftText,
      editingMentions: edit?.mentions,
      source: edit?.source,
      onEdit: blocked ? undefined : state.editQueuedChatMessage,
      onEditChange: blocked ? undefined : state.updateQueuedChatMessageEdit,
      onEditSubmit: blocked
        ? undefined
        : () => {
            if (edit && activeQueuedMessageEdit(state) === edit) {
              state.submitQueuedChatMessageEdit();
            }
          },
      onCancel: state.cancelQueuedChatMessageEdit,
    },
  };
}

export function ComposerChatQueue(view: {
  composer: ChatComposerProps;
  disabledReasonId?: string;
}) {
  const canAct = () =>
    view.composer.connected && view.composer.canSend && !view.composer.submitDisabledReason;
  const controls = createMemo(() => {
    const composer = view.composer;
    const queuedEdit = composer.queuedEdit;
    return queuedEdit && "bind" in queuedEdit
      ? queuedEdit.bind(bindQueueControls)
      : {
          queuedEdit,
          onQueueCopy: composer.onQueueCopy,
          onQueueResume: composer.onQueueResume,
          onQueueClear: composer.onQueueClear,
        };
  });
  return (
    <ChatQueue
      queue={view.composer.queue}
      displayQueue={view.composer.displayQueue}
      connected={view.composer.connected}
      offline={view.composer.offline}
      canRemoveServerQueued={canAct()}
      onQueueRetry={canAct() ? view.composer.onQueueRetry : undefined}
      onQueueSteer={view.composer.onQueueSteer}
      onSteerNow={view.composer.onSteerNow}
      availability={view.composer}
      disabledReasonId={view.disabledReasonId}
      onQueueMove={view.composer.onQueueMove}
      pausedQueueIds={view.composer.pausedQueueIds}
      hiddenPausedCount={view.composer.hiddenPausedCount}
      onQueueResume={controls().onQueueResume}
      onQueueClear={controls().onQueueClear}
      queuedEdit={controls().queuedEdit}
      sendShortcut={view.composer.sendShortcut}
      onQueueRemove={view.composer.onQueueRemove}
      onQueueCopy={controls().onQueueCopy}
    />
  );
}

function ChatQueueItem(rowProps: {
  item: ChatQueueDisplayItem;
  controls: ChatQueueProps;
  reorder: ChatQueueReorder;
  mixedPause: boolean;
}) {
  const menuId = createUniqueId();
  let menu!: MenuHandle;
  const queueEditor = connectedElementRef<HTMLTextAreaElement>();
  let pointerSelection = false;
  const item = () => rowProps.item;
  const reorder = () => rowProps.reorder;
  const edit = () => rowProps.controls.queuedEdit;
  const hasAuthorAvatar = () => Boolean(formatSenderLabel(item().sender));
  const images = createMemo(() =>
    item().attachments?.filter((attachment) => attachment.mimeType.startsWith("image/")),
  );
  const previewUrl = createMemo(() => {
    const image = images()?.[0];
    return image ? getChatAttachmentPreviewUrl(image) : null;
  });
  const paused = () =>
    item().paused === true || rowProps.controls.pausedQueueIds?.has(item().id) === true;
  const failed = () => item().sendState === "failed" || item().sendState === "held";
  const refused = () =>
    item().sendState === "waiting-reconnect" &&
    !item().sendAttempts &&
    Boolean(item().sendError) &&
    rowProps.controls.connected === true;
  const reconnecting = () =>
    !item().serverQueued &&
    !failed() &&
    (rowProps.controls.offline === true ||
      isChatSendReconnecting(item().sendState, rowProps.controls.connected));
  const waitingLabel = () =>
    rowProps.mixedPause && !paused() && item().queueMode !== "steer"
      ? t("chat.queue.states.followup")
      : null;
  const steering = () =>
    item().steering ||
    (item().waitingForInjection &&
      !isFollowUpQueueMode(item().queueMode) &&
      (item().sendState === "submitting" || item().sendState === "sending"));
  const stateLabel = (): string | null => {
    if (steering()) {
      return t("chat.pendingInputs.steering");
    }
    if (item().cancelled) {
      return t("chat.queue.notSent");
    }
    if (item().waitingFor === "automation") {
      return t("chat.queue.states.waitingForAutomation");
    }
    if (item().waitingFor === "background") {
      return t("chat.queue.states.waitingForBackground");
    }
    if (item().serverQueued) {
      return paused() ? null : t("chat.queue.states.followup");
    }
    const queueItem: ChatQueueItem = item();
    const offline: boolean = !item().serverQueued && rowProps.controls.offline === true;
    const connected: boolean | undefined = rowProps.controls.connected;
    if (offline && queueItem.sendState !== "failed" && queueItem.sendState !== "held") {
      return t("chat.queue.states.waitingForReconnect");
    }
    switch (queueItem.sendState) {
      case "waiting-model":
      case "waiting-idle":
        return waitingLabel();
      case "executing-command":
        return t("chat.queue.states.runningCommand");
      case "waiting-reconnect":
        return isChatSendReconnecting(queueItem.sendState, connected)
          ? t("chat.queue.states.waitingForReconnect")
          : queueItem.admissionPending
            ? t("chat.queue.states.waitingForConfirmation")
            : waitingLabel();
      case "held":
        return t("chat.queue.states.needsReview");
      case "failed":
        return t("common.failed");
      default:
        return waitingLabel();
    }
  };
  const steered = () => item().queueMode === "steer" && stateLabel() === null;
  const busy = () =>
    item().sendState === "executing-command" ||
    item().sendState === "submitting" ||
    item().sendState === "sending";
  const editing = () => edit()?.editingId === item().id;
  const editBlockedReason = () =>
    editing() &&
    (edit()?.blocked ??
      (rowProps.controls.availability?.canSend === false && !edit()?.onEditChange))
      ? queueBlockedReason(rowProps.controls.availability)
      : undefined;
  const sharedReasonId = () =>
    rowProps.controls.availability?.providerPaused ? undefined : rowProps.controls.disabledReasonId;
  const editReasonId = () =>
    editBlockedReason() ? (sharedReasonId() ?? `chat-queue-edit-reason-${menuId}`) : undefined;
  const mentionText = () => edit()?.editingText ?? item().text;
  const mentions = () => edit()?.editingMentions;
  const steerOffered = () =>
    Boolean(
      rowProps.controls.availability?.connected !== false &&
      rowProps.controls.availability?.canSend !== false &&
      rowProps.controls.onQueueSteer,
    );
  const canSteer = () => steerOffered() && isSteerableQueuedMessage(item()) && !editing();
  const showsSteer = () =>
    steerOffered() &&
    !editing() &&
    !item().localCommandName &&
    !item().intent &&
    (isSteerableQueuedMessage(item()) || item().sendState === "waiting-model");
  const segment = createMemo(() => reorder().segments.find((ids) => ids.includes(item().id)) ?? []);
  const moveIndex = () => segment().indexOf(item().id);
  const move = () => rowProps.controls.onQueueMove;
  const showsHandle = () => Boolean(move()) && reorder().offered;
  const canMove = () => showsHandle() && moveIndex() >= 0 && segment().length > 1;
  const editable = () =>
    Boolean(edit()?.onEdit) &&
    (isMovableGatewayQueueItem(item())
      ? item().editable === true
      : isMovableChatQueueItem(item()) && !item().localCommandName);
  const canEdit = () => editable() && !edit()?.editingId;
  const text = () =>
    item().text.trim() ||
    describeChatQueueAttachmentLabels(
      item().attachments?.map(({ fileName, mimeType }) =>
        mimeType.startsWith("image/") ? undefined : fileName,
      ) ?? [],
      images()?.length,
    );
  const [announcedIndex, setAnnouncedIndex] = createSignal<number>();
  const moveBy = (delta: -1 | 1, control: HTMLElement | undefined) => {
    const to = moveIndex() + delta;
    const targetId = segment()[to];
    if (!canMove() || !targetId) {
      return;
    }
    move()?.(item().id, targetId);
    onSettled(() => {
      if (moveIndex() === to) {
        setAnnouncedIndex(to);
      }
      if (
        control?.isConnected &&
        !control.matches(":disabled") &&
        control.ownerDocument.activeElement === control.ownerDocument.body
      ) {
        control.focus({ preventScroll: true });
      }
    });
  };
  const menuItems = () => {
    const items: MenuItem[] = [];
    if (editable()) {
      items.push({
        id: "edit",
        label: t("chat.queue.editQueuedMessage"),
        icon: <Icon name="pencil" />,
        disabled: !canEdit(),
        attributes: {
          onClick: (event) => {
            pointerSelection = event.detail > 0;
          },
        },
      });
    }
    if (canMove()) {
      items.push(
        {
          id: "move-earlier",
          label: t("chat.queue.moveEarlier"),
          icon: <Icon name="arrowUp" />,
          disabled: moveIndex() === 0,
        },
        {
          id: "move-later",
          label: t("chat.queue.moveLater"),
          icon: <Icon name="arrowDown" />,
          disabled: moveIndex() === segment().length - 1,
        },
      );
    }
    return items;
  };
  const renderDeliveryAction = (
    action: "retry" | "steer",
    disabled = false,
    blockedReason?: string | null,
  ) => (
    <openclaw-tooltip
      open-on-click
      prop:content={blockedReason ?? ""}
      prop:disabled={!blockedReason}
    >
      <button
        class={["chat-queue__action", `chat-queue__${action}`]}
        type="button"
        disabled={disabled && !blockedReason}
        aria-disabled={disabled || blockedReason ? "true" : undefined}
        aria-label={t(`chat.queue.${action}QueuedMessage`)}
        onClick={() => {
          if (blockedReason) {
            return;
          }
          if (action === "retry") {
            rowProps.controls.onQueueRetry?.(item().id);
          } else {
            rowProps.controls.onQueueSteer?.(item().id);
          }
        }}
      >
        {action === "retry" ? <Icon name="refresh" /> : <Icon name="arrowUp" />}
        <span>{t(`chat.queue.${action}`)}</span>
      </button>
    </openclaw-tooltip>
  );
  return (
    <div
      class={[
        "chat-queue__item",
        {
          "chat-queue__item--no-avatar": !hasAuthorAvatar(),
          "chat-queue__item--with-images": Boolean(previewUrl()),
          "chat-queue__item--steered": steered(),
          "chat-queue__item--failed": failed(),
          "chat-queue__item--reconnect": reconnecting(),
          "chat-queue__item--editing": editing(),
        },
      ]}
      data-chat-queue-item={item().id}
      onClick={(event) => {
        const row = event.currentTarget;
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        if (!canEdit() || target.closest(QUEUE_ROW_CONTROL_SELECTOR)) {
          queueDoubleClickEditRows.delete(row);
        } else if (event.detail === 1) {
          queueDoubleClickEditRows.add(row);
        }
      }}
      onDblClick={(event) => {
        const row = event.currentTarget;
        if (!canEdit() || !queueDoubleClickEditRows.has(row) || row.closest("fieldset:disabled")) {
          return;
        }
        queueDoubleClickEditRows.delete(row);
        event.stopPropagation();
        markQueueEditFocus(row, false);
        edit()?.onEdit?.(item().id);
      }}
      onDragOver={(event: DragEvent) => {
        if (!canMove() || !event.dataTransfer?.types.includes(DRAG_MIME)) {
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropTarget(event, true);
      }}
      onDragLeave={(event: DragEvent) => {
        if (canMove()) {
          setDropTarget(event, false);
        }
      }}
      onDrop={(event: DragEvent) => {
        if (!canMove()) {
          return;
        }
        const draggedId = event.dataTransfer?.getData(DRAG_MIME);
        setDropTarget(event, false);
        if (!draggedId || draggedId === item().id || !segment().includes(draggedId)) {
          return;
        }
        event.preventDefault();
        move()?.(draggedId, item().id);
      }}
    >
      {showsHandle() ? (
        <button
          class="chat-queue__leading chat-queue__grip"
          type="button"
          draggable={canMove() ? "true" : "false"}
          disabled={!canMove()}
          aria-label={
            canMove() ? t("chat.queue.reorderQueuedMessage") : t("chat.queue.reorderUnavailable")
          }
          aria-keyshortcuts={canMove() ? "ArrowUp ArrowDown" : undefined}
          onDragStart={(event: DragEvent) => {
            if (!canMove()) {
              return;
            }
            event.dataTransfer?.setData(DRAG_MIME, item().id);
            if (event.dataTransfer) {
              event.dataTransfer.effectAllowed = "move";
            }
          }}
          onDragEnd={stopQueueDragAutoScroll}
          onKeyDown={(event) => {
            if (!canMove()) {
              return;
            }
            const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
            if (delta === 0) {
              return;
            }
            event.preventDefault();
            moveBy(delta, event.currentTarget);
          }}
        >
          <span class="chat-queue__grip-state chat-queue__grip-state--idle" aria-hidden="true">
            <QueueWaitingIcon />
          </span>
          {canMove() ? (
            <span class="chat-queue__grip-state chat-queue__grip-state--active" aria-hidden="true">
              <Icon name="gripVertical" />
            </span>
          ) : null}
        </button>
      ) : (
        <span class="chat-queue__leading chat-queue__icon" aria-hidden="true">
          <QueueWaitingIcon />
        </span>
      )}
      <ChatAuthorAvatar sender={item().sender} />
      {previewUrl() && images() ? (
        <img
          class="chat-queue__images"
          src={previewUrl() ?? undefined}
          alt={t("chat.queue.imageCount", { count: String(images()?.length ?? 0) })}
          draggable="false"
          width="24"
          height="24"
          loading="lazy"
          decoding="async"
        />
      ) : null}
      {editing() ? (
        <textarea
          class="chat-queue__edit-input"
          enterkeyhint="enter"
          rows="1"
          ref={[
            elementRef(queueEditor.bind),
            (element) =>
              mountQueueEditInput(element, edit()?.editingText ?? item().text, mentions()),
            liveValue(() => edit()?.editingText ?? item().text, fitQueueEditInput),
          ]}
          aria-label={t("chat.queue.editQueuedMessage")}
          disabled={Boolean(editBlockedReason())}
          aria-describedby={editReasonId()}
          title={editBlockedReason()}
          onBeforeInput={(event) => {
            queueMentionInputs.set(event.currentTarget, {
              value: event.currentTarget.value,
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
              inputType: event.inputType,
            });
          }}
          onInput={(event) => {
            const textarea = event.currentTarget;
            fitQueueEditInput(textarea);
            const input = queueMentionInputs.get(textarea);
            queueMentionInputs.delete(textarea);
            const history = queueMentionHistory.get(textarea);
            const replayed = history
              ? replayQueueMentions(history, textarea.value, input?.inputType)
              : undefined;
            const currentMentions = mentions() ?? [];
            const nextMentions =
              replayed ??
              (currentMentions.length
                ? updateHumanMentions(mentionText(), textarea.value, currentMentions, input)
                : []);
            if (history && !replayed) {
              recordQueueMentions(history, textarea.value, nextMentions);
            }
            edit()?.onEditChange?.(textarea.value, nextMentions);
          }}
          onKeyDown={(event) => {
            if (keepMobileReturnNative(event) || isComposingKeyboardEvent(event)) {
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              edit()?.onCancel();
            } else if (matchesSendShortcut(event, rowProps.controls.sendShortcut ?? "enter")) {
              event.preventDefault();
              edit()?.onEditSubmit?.();
            }
          }}
          onCompositionEnd={recordCompositionEnd}
          onKeyUp={clearCompositionEnd}
          onBlur={clearCompositionEnd}
        />
      ) : (
        <span class="chat-queue__copy">
          <QueueMessageText raw={item().text} text={text()} mentions={item().mentions} />
          <span class="chat-queue__states">
            {paused() ? (
              <span class="chat-queue__state">{t("chat.queue.states.paused")}</span>
            ) : null}
            {steered() && !paused() && !canSteer() ? (
              <span class="chat-queue__badge chat-queue__badge--steered">
                {t("chat.queue.steer")}
              </span>
            ) : null}
            {stateLabel() && (!failed() || !item().sendError) ? (
              <span
                class={{
                  "chat-queue__badge": failed() || reconnecting(),
                  "chat-queue__badge--reconnect": !failed() && reconnecting(),
                  "chat-queue__state": !failed() && !reconnecting(),
                }}
                title={reconnecting() ? item().sendError : undefined}
              >
                {stateLabel()}
              </span>
            ) : null}
          </span>
        </span>
      )}
      <span class="chat-queue__actions">
        {item().cancelled ? (
          <ChatQueueCopyAction onCopy={() => rowProps.controls.onQueueCopy?.(item().id)} />
        ) : null}
        {(failed() || refused()) && !editing() && rowProps.controls.onQueueRetry
          ? renderDeliveryAction("retry")
          : null}
        {showsSteer()
          ? renderDeliveryAction(
              "steer",
              !canSteer(),
              rowProps.controls.availability?.submitDisabledReason,
            )
          : null}
        {editing() ? (
          <>
            {mentions()?.length ? (
              <IconButton
                size={28}
                icon="atSign"
                label={t("chat.mentions.remove")}
                disabled={Boolean(editBlockedReason())}
                onClick={() => {
                  edit()?.onEditChange?.(mentionText(), []);
                  const editor = queueEditor.read();
                  if (editor) {
                    resetQueueMentionHistory(editor, mentionText(), []);
                  }
                  focusComposerInput(editor, { preventScroll: true });
                }}
              />
            ) : null}
            <button
              class="chat-queue__edit-submit"
              type="button"
              aria-label={t("chat.runControls.sendMessage")}
              disabled={!edit()?.onEditSubmit}
              aria-describedby={editReasonId()}
              title={editBlockedReason()}
              onClick={() => edit()?.onEditSubmit?.()}
            >
              <Icon name="check" />
            </button>
            <button
              class="chat-queue__edit-cancel"
              type="button"
              aria-label={t("chat.queue.cancelEdit")}
              onClick={() => edit()?.onCancel()}
            >
              <Icon name="x" />
            </button>
          </>
        ) : null}
        {item().sendNow && rowProps.controls.onSteerNow ? (
          <button
            class="chat-queue__action chat-queue__steer"
            type="button"
            onClick={() => rowProps.controls.onSteerNow?.(item().pendingRunId!)}
          >
            <Icon name="arrowUp" />
            <span>{t("chat.pendingInputs.sendNow")}</span>
          </button>
        ) : null}
        {busy() || editing() || steering() ? null : (
          <button
            class="chat-queue__remove"
            type="button"
            disabled={
              item().removing ||
              (item().serverQueued &&
                !item().cancelled &&
                (item().unconfirmed || !rowProps.controls.canRemoveServerQueued))
            }
            aria-busy={item().removing ? "true" : undefined}
            aria-label={t("chat.queue.removeQueuedMessage")}
            onClick={(event: MouseEvent) => {
              if (event.detail <= 1) {
                rowProps.controls.onQueueRemove(item().id);
              }
            }}
            onDblClick={(event: MouseEvent) => event.stopPropagation()}
          >
            {item().removing ? (
              <span class="btn__spinner" aria-hidden="true" />
            ) : (
              <Icon name="trash" />
            )}
          </button>
        )}
        {editing() || (!editable() && !canMove()) ? null : (
          <Menu
            id={`chat-queue-${menuId}`}
            class="chat-queue__overflow"
            placement="top-end"
            label={t("chat.queue.actionsForQueuedMessage", { message: text() })}
            triggerClass="chat-queue__more"
            trigger={<Icon name="moreHorizontal" />}
            disabled={!canEdit() && !canMove()}
            items={menuItems()}
            ref={(handle) => {
              menu = handle;
            }}
            onSelect={(selected) => {
              const keyboard = !pointerSelection;
              pointerSelection = false;
              if (selected.id === "edit" && canEdit()) {
                markQueueEditFocus(menu.overlay.surface.closest(".chat-queue__item"), keyboard);
                edit()?.onEdit?.(item().id);
              } else if (selected.id === "move-earlier" || selected.id === "move-later") {
                moveBy(selected.id === "move-earlier" ? -1 : 1, menu.overlay.trigger);
              }
            }}
          />
        )}
      </span>
      <span class="sr-only" aria-atomic="true">
        {announcedIndex() === moveIndex() && canMove()
          ? t("chat.queue.messagePosition", {
              message: text(),
              position: String(moveIndex() + 1),
              count: String(segment().length),
            })
          : null}
      </span>
      {editBlockedReason() ? (
        !sharedReasonId() && (
          <span class="chat-queue__error" id={editReasonId()}>
            {editBlockedReason()}
          </span>
        )
      ) : item().sendError && !reconnecting() ? (
        <span class="chat-queue__error">
          {failed() && stateLabel() ? <span class="chat-queue__badge">{stateLabel()}</span> : null}
          <span class="chat-queue__error-text">{item().sendError}</span>
        </span>
      ) : null}
    </div>
  );
}
