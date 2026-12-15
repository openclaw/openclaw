import { For, createMemo, createUniqueId, onSettled } from "solid-js";
import "../../../styles/chat/composer-queue-content.css";
import { IconButton } from "../../../components/solid/icon-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu, type MenuHandle } from "../../../components/solid/menu.tsx";
import { StrokeIcon } from "../../../components/solid/stroke-icon.tsx";
import {
  chatQueueMovableSegments,
  isMovableChatQueueItem,
} from "../../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem, ChatQueueDisplayItem } from "../../../lib/chat/chat-types.ts";
import { updateHumanMentions, type HumanMentionInput } from "../../../lib/chat/human-mentions.ts";
import { formatSenderLabel } from "../../../lib/chat/sender-label.ts";
import { focusComposerInput, selectComposerInput } from "../../../lib/composer-input.ts";
import { clearCompositionEnd, recordCompositionEnd } from "../../../lib/ime.ts";
import { connectedElementRef, elementRef } from "../../../lib/reactive/element-ref.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { liveValue } from "../../../lib/reactive/live-value.ts";
import { getChatAttachmentPreviewUrl } from "../attachment-payload-store.ts";
import { isQueuedSendInlineState } from "../chat-progress.ts";
import { isSteerableQueuedMessage } from "../chat-queue.ts";
import {
  describeChatQueueAttachmentLabels,
  isChatSendReconnecting,
} from "../chat-send-presentation.ts";
import { ChatAuthorAvatar } from "./chat-author-avatar.ts";
import { handleQueueEditKeydown } from "./chat-composer-keydown.ts";
import { ChatQueueCopyAction } from "./chat-composer-queue-copy.tsx";
import { QueueMessageText } from "./chat-composer-queue-text.tsx";
import type { ChatComposerProps } from "./chat-composer-types.ts";

type ChatQueueProps = {
  queue: ChatQueueItem[];
  displayQueue?: ChatQueueDisplayItem[];
  connected?: boolean;
  offline?: boolean;
  canAbort?: boolean;
  canRemoveServerQueued?: boolean;
  onQueueRetry?: (id: string) => void;
  onQueueSteer?: (id: string) => void;
  onQueueMove?: (id: string, targetId: string) => void;
  queuePaused?: boolean;
  onQueueResume?: () => void;
  onQueueClear?: () => void;
  queuedEdit?: ChatComposerProps["queuedEdit"];
  onQueueRemove: (id: string) => void;
  onQueueCopy?: (id: string) => void;
};

/** Queue-level reorder facts: what the column shows, and what may move where. */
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
// The leading glyph identifies the object, not its transient delivery state.
// Row tone, badges, and actions carry failure, review, reconnect, and steer.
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
// The in-flight queue drag, so rows accept it without reading the payload,
// which browsers protect during dragover and other windows can forge.
let queueDragId: string | undefined;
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

function mountQueueEditInput(element: HTMLTextAreaElement, value: string): void {
  // Seed each mounted editor once so rerenders cannot overwrite user input or selection.
  element.value = value;
  queueMicrotask(() => {
    if (element.isConnected) {
      fitQueueEditInput(element);
      focusComposerInput(element);
      selectComposerInput(element, value.length, value.length);
    }
  });
}

export function renderChatQueueSolid(props: ChatQueueProps) {
  const visibleQueue = createMemo(() => {
    const items = (props.displayQueue ?? props.queue).filter(
      (item) =>
        item.sendState !== "submitting" &&
        item.sendState !== "sending" &&
        !isQueuedSendInlineState(item),
    );
    const edit = props.queuedEdit;
    // A retired source stays available for recovery without recreating an outbox row.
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
      segments: chatQueueMovableSegments(
        props.queue,
        (item) =>
          visibleIds.has(item.id) &&
          isMovableChatQueueItem(item) &&
          item.id !== props.queuedEdit?.editingId,
      ).map((rows) => rows.map((row) => row.id)),
      offered: visibleQueue().filter(isMovableChatQueueItem).length > 1,
    };
  });
  const globalState = createMemo(() => {
    const head = props.queue.find((item) => item.sendState !== "failed" || item.localCommandName);
    return head?.sendState === "held" && isQueuedSendInlineState(head)
      ? { label: t("chat.queue.states.blockedByReview"), tone: "warn" }
      : props.queuePaused
        ? { label: t("chat.queue.states.pausedByStop"), tone: "paused" }
        : visibleQueue().some((item) => item.sendState === "waiting-model") && !props.offline
          ? { label: t("chat.queue.states.applyingSettings"), tone: "settings" }
          : null;
  });
  let scrollRegion: HTMLDivElement | undefined;
  onSettled(() => () => {
    if (queueDragScroll?.container === scrollRegion) {
      stopQueueDragAutoScroll();
    }
  });
  return (
    <>
      {visibleQueue().length > 0 ? (
        <div class="chat-queue" role="status" aria-live="polite">
          {globalState()?.tone === "paused" ? (
            <div class="chat-queue__paused" data-chat-queue-global-state="paused">
              <span class="chat-queue__leading">
                <Icon name="pause" />
              </span>
              <span class="chat-queue__paused-copy">
                <span class="chat-queue__paused-title">{globalState()!.label}</span>
                <span class="chat-queue__paused-reason">
                  {t("chat.queue.states.pausedByStopReason")}
                </span>
              </span>
              <span class="chat-queue__actions">
                {props.onQueueClear ? (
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
                    onClick={() => props.onQueueResume?.()}
                  >
                    <Icon name="play" />
                    <span>{t("chat.queue.resume")}</span>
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
              if (queueDragId) {
                // The chat drop surface cancels every non-file drag it sees,
                // which would overwrite the row's accepted move.
                event.stopPropagation();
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
            <For each={visibleQueue()} keyed={(item) => item.id}>
              {(item) => <ChatQueueItem item={item()} controls={props} reorder={reorder()} />}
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

function ChatQueueItem(rowProps: {
  item: ChatQueueDisplayItem;
  controls: ChatQueueProps;
  reorder: ChatQueueReorder;
}) {
  const menuId = createUniqueId();
  let menu!: MenuHandle;
  const queueEditor = connectedElementRef<HTMLTextAreaElement>();
  let pointerSelection = false;
  let pressedControl = false;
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
  const failed = () => item().sendState === "failed" || item().sendState === "held";
  const reconnecting = () =>
    !item().serverQueued &&
    !failed() &&
    (rowProps.controls.offline === true ||
      isChatSendReconnecting(item().sendState, rowProps.controls.connected));
  const stateLabel = (): string | null => {
    if (item().cancelled) {
      return t("chat.queue.notSent");
    }
    if (item().serverQueued) {
      return t("chat.queue.states.followup");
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
        return null;
      case "executing-command":
        return t("chat.queue.states.runningCommand");
      case "waiting-reconnect":
        return isChatSendReconnecting(queueItem.sendState, connected)
          ? t("chat.queue.states.waitingForReconnect")
          : null;
      case "held":
        return t("chat.queue.states.needsReview");
      case "failed":
        return t("common.failed");
      default:
        return null;
    }
  };
  const steered = () => item().queueMode === "steer" && stateLabel() === null;
  const busy = () => item().sendState === "executing-command";
  const editing = () => edit()?.editingId === item().id;
  const mentionText = () => edit()?.editingText ?? item().text;
  const mentions = () => edit()?.editingMentions;
  const canSteer = () =>
    Boolean(rowProps.controls.canAbort && rowProps.controls.onQueueSteer) &&
    isSteerableQueuedMessage(item()) &&
    !editing();
  const showsSteer = () =>
    Boolean(rowProps.controls.canAbort && rowProps.controls.onQueueSteer) &&
    !editing() &&
    !item().localCommandName &&
    !item().intent &&
    (isSteerableQueuedMessage(item()) || item().sendState === "waiting-model");
  const segment = createMemo(() => reorder().segments.find((ids) => ids.includes(item().id)) ?? []);
  const moveIndex = () => segment().indexOf(item().id);
  const move = () => rowProps.controls.onQueueMove;
  // Queue-level: once any row can move, every row's state icon slot becomes the
  // handle (a grip on movable rows) so text stays on one x without a second column.
  const showsHandle = () => Boolean(move()) && reorder().offered;
  const canMove = () => showsHandle() && moveIndex() >= 0 && segment().length > 1;
  // Every row keeps its handle and action slots in every state and goes inert
  // instead of empty while an edit is open, so no column moves mid-flow.
  const editable = () =>
    Boolean(edit()?.onEdit) && isMovableChatQueueItem(item()) && !item().localCommandName;
  const canEdit = () => editable() && !edit()?.editingId;
  const text = () => {
    const attachments = item().attachments ?? [];
    return (
      item().text.trim() ||
      describeChatQueueAttachmentLabels(
        attachments.some((attachment) => attachment.selectionAnnotation)
          ? attachments.map(({ fileName }) => fileName)
          : [],
        attachments.length,
      )
    );
  };
  const renderDeliveryAction = (action: "retry" | "steer", disabled = false) => (
    <button
      class={["chat-queue__action", `chat-queue__${action}`]}
      type="button"
      disabled={disabled}
      aria-label={t(`chat.queue.${action}QueuedMessage`)}
      onClick={() =>
        action === "retry"
          ? rowProps.controls.onQueueRetry?.(item().id)
          : rowProps.controls.onQueueSteer?.(item().id)
      }
    >
      {action === "retry" ? <Icon name="refresh" /> : <Icon name="arrowUp" />}
      <span>{t(`chat.queue.${action}`)}</span>
    </button>
  );
  // The error occupies the grid's final columns below the primary row, so a
  // diagnostic grows the attached tray without disturbing its action rail.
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
          "chat-queue__item--movable": canMove(),
        },
      ]}
      data-chat-queue-item={item().id}
      draggable={canMove() ? "true" : "false"}
      onPointerDown={(event) => {
        // The whole card drags; its controls keep their own press gestures.
        const control =
          event.target instanceof Element ? event.target.closest(QUEUE_ROW_CONTROL_SELECTOR) : null;
        pressedControl = control !== null && !control.classList.contains("chat-queue__grip");
      }}
      onDragStart={(event: DragEvent) => {
        if (!canMove() || pressedControl) {
          event.preventDefault();
          return;
        }
        queueDragId = item().id;
        event.dataTransfer?.setData(DRAG_MIME, item().id);
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
        }
      }}
      onDragEnd={() => {
        queueDragId = undefined;
        stopQueueDragAutoScroll();
      }}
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
        if (!canEdit() || !queueDoubleClickEditRows.has(row)) {
          return;
        }
        queueDoubleClickEditRows.delete(row);
        event.stopPropagation();
        markQueueEditFocus(row, false);
        edit()?.onEdit?.(item().id);
      }}
      onDragOver={(event: DragEvent) => {
        // A drop cannot cross a hidden delivery barrier.
        if (!canMove() || !queueDragId || !segment().includes(queueDragId)) {
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = "move";
        }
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
        const draggedId = queueDragId;
        queueDragId = undefined;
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
          disabled={!canMove()}
          aria-label={
            canMove() ? t("chat.queue.reorderQueuedMessage") : t("chat.queue.reorderUnavailable")
          }
          aria-keyshortcuts={canMove() ? "ArrowUp ArrowDown" : undefined}
          onKeyDown={(event) => {
            if (!canMove()) {
              return;
            }
            const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
            if (delta === 0) {
              return;
            }
            // Arrow keys on the handle reorder, so they must not also scroll
            // the transcript.
            event.preventDefault();
            const targetId = segment()[moveIndex() + delta];
            if (targetId) {
              const handle = event.currentTarget;
              move()?.(item().id, targetId);
              // Restore only after the keyed move settles, without stealing newer focus.
              onSettled(() => {
                if (
                  handle.isConnected &&
                  !handle.disabled &&
                  handle.ownerDocument.activeElement === handle.ownerDocument.body
                ) {
                  handle.focus({ preventScroll: true });
                }
              });
            }
          }}
        >
          {canMove() ? <Icon name="gripVertical" /> : <QueueWaitingIcon />}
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
            (element) => mountQueueEditInput(element, edit()?.editingText ?? item().text),
            liveValue(() => edit()?.editingText ?? item().text, fitQueueEditInput),
          ]}
          aria-label={t("chat.queue.editQueuedMessage")}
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
            const currentMentions = mentions();
            if (currentMentions?.length) {
              edit()?.onEditChange?.(
                textarea.value,
                updateHumanMentions(
                  mentionText(),
                  textarea.value,
                  currentMentions,
                  queueMentionInputs.get(textarea),
                ),
              );
            } else {
              edit()?.onEditChange?.(textarea.value);
            }
            queueMentionInputs.delete(textarea);
          }}
          onKeyDown={(event) => handleQueueEditKeydown(event, edit())}
          onCompositionEnd={recordCompositionEnd}
          onKeyUp={clearCompositionEnd}
          onBlur={clearCompositionEnd}
        />
      ) : (
        <span class="chat-queue__copy">
          <QueueMessageText raw={item().text} text={text()} mentions={item().mentions} />
          {steered() && !canSteer() ? (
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
      )}
      <span class="chat-queue__actions">
        {item().cancelled ? (
          <ChatQueueCopyAction onCopy={() => rowProps.controls.onQueueCopy?.(item().id)} />
        ) : null}
        {failed() && !editing() && rowProps.controls.onQueueRetry
          ? renderDeliveryAction("retry")
          : null}
        {showsSteer() ? renderDeliveryAction("steer", !canSteer()) : null}
        {editing() ? (
          <>
            {mentions()?.length ? (
              <IconButton
                size={28}
                icon="atSign"
                label={t("chat.mentions.remove")}
                onClick={() => {
                  edit()?.onEditChange?.(mentionText(), []);
                  focusComposerInput(queueEditor.read(), { preventScroll: true });
                }}
              />
            ) : null}
            <button
              class="chat-queue__edit-submit"
              type="button"
              aria-label={t("chat.runControls.sendMessage")}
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
        {busy() || editing() ? null : (
          <button
            class="chat-queue__remove"
            type="button"
            disabled={
              item().removing ||
              (item().serverQueued && !item().cancelled && !rowProps.controls.canRemoveServerQueued)
            }
            aria-busy={item().removing ? "true" : undefined}
            aria-label={t("chat.queue.removeQueuedMessage")}
            onClick={(event: MouseEvent) => {
              // Chromium retargets click 2 after row removal; detail still owns the gesture.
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
        {editing() || !editable() ? null : (
          <Menu
            id={`chat-queue-${menuId}`}
            class="chat-queue__overflow"
            placement="top-end"
            label={t("chat.queue.moreActions")}
            triggerClass="chat-queue__more"
            trigger={<Icon name="moreHorizontal" />}
            disabled={!canEdit()}
            items={[
              {
                id: "edit",
                label: t("chat.queue.editQueuedMessage"),
                icon: <Icon name="pencil" />,
                disabled: !canEdit(),
                attributes: {
                  onClick: (event) => {
                    // Programmatic menu focus can retain :focus-visible after a pointer click.
                    pointerSelection = event.detail > 0;
                  },
                },
              },
            ]}
            ref={(handle) => {
              menu = handle;
            }}
            onSelect={(selected) => {
              const keyboard = !pointerSelection;
              pointerSelection = false;
              if (selected.id === "edit" && canEdit()) {
                markQueueEditFocus(menu.overlay.surface.closest(".chat-queue__item"), keyboard);
                edit()?.onEdit?.(item().id);
              }
            }}
          />
        )}
      </span>
      {item().sendError && !reconnecting() ? (
        <span class="chat-queue__error">
          {failed() && stateLabel() ? <span class="chat-queue__badge">{stateLabel()}</span> : null}
          <span class="chat-queue__error-text">{item().sendError}</span>
        </span>
      ) : null}
    </div>
  );
}
