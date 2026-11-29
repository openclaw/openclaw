import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { ErrorDetails } from "../components/config-error.tsx";
import { Icon, type IconName } from "../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../components/solid/identity-avatar.tsx";
import { ViewerAvatar } from "../components/solid/viewer-facepile.tsx";
import { formatUiExternalText } from "./format-error.ts";
import { MentionToastText } from "./mention-toast-text.tsx";
import { shouldHandleNavigationClick } from "./navigation-click.ts";
import { t } from "./reactive/i18n.ts";
import {
  resolveToastAnchorRect,
  TOAST_VISIBLE_LIMIT,
  type ToastOptions,
  type ToastLane,
  type ToastSeverity,
} from "./toast.ts";
import toastStyles from "../styles/toast.css?inline";

const SEVERITY_ICONS = {
  success: "circleCheck",
  info: "info",
  warning: "alertTriangle",
  error: "circleAlert",
  progress: "loaderCircle",
} as const satisfies Record<ToastSeverity, IconName>;

/** Shared presentation; transient and persistent owners keep their own lifetimes. */
export function ToastNotice(props: {
  toast: ToastOptions;
  class?: string;
  action?: JSX.Element;
  detailAction?: JSX.Element;
  detailLabel?: string;
  dismissLabel?: string;
  lane?: ToastLane;
  active?: boolean;
  depth?: number;
  open?: boolean;
  onDismiss?: (reason: "action" | "dismiss") => void;
  onHover?: (hovered: boolean) => void;
  onFocus?: (focused: boolean) => void;
  onExit?: () => void;
}) {
  const toast = () => props.toast;
  const anchor = createMemo(() =>
    props.lane === "anchored" ? resolveToastAnchorRect(toast().anchor) : null,
  );
  const lane = () => props.lane;
  const dismiss = (reason: "action" | "dismiss") => props.onDismiss?.(reason);
  const content = createMemo(() => toast().message);
  const hasAction = () => Boolean(toast().actionLabel && (toast().actionHref || toast().onAction));
  const [singleRow, setSingleRow] = createSignal(false);
  let swipeStart: Touch | undefined;
  let contentElement!: HTMLDivElement;
  let bodyElement!: HTMLDivElement;
  let messageElement!: HTMLSpanElement;
  let actionElement: HTMLAnchorElement | HTMLButtonElement | undefined;
  onSettled(() => {
    const measure = () => {
      const action = hasAction() ? actionElement : undefined;
      const titleHeight = messageElement.offsetHeight;
      // Measure the contents, not the card: padding must not feed back into the
      // decision, and collapsed stack cards borrow the newest card's height.
      setSingleRow(
        titleHeight > 0 &&
          titleHeight <= Number.parseFloat(getComputedStyle(messageElement).lineHeight) + 1 &&
          (!action || action.offsetTop < bodyElement.offsetTop + bodyElement.offsetHeight),
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(contentElement);
    observer.observe(messageElement);
    measure();
    return () => observer.disconnect();
  });
  // Two-sentence copy reads as a title and a muted description, without rewording.
  const copy = createMemo(() => {
    const value = content();
    const text = typeof value === "string" ? formatUiExternalText(value) : "";
    const split =
      toast().description || toast().mention ? null : /^(.+?[.!?])\s+(?=\p{Lu})(.+)$/su.exec(text);
    return split
      ? { title: split[1]!, description: split[2]! }
      : { title: text, description: toast().description };
  });
  const message = createMemo(() => {
    const value = content();
    if (typeof value === "string") {
      return copy().title;
    }
    // Snapshot only on message changes: inserting a fragment consumes its children.
    return value instanceof DocumentFragment ? Array.from(value.childNodes) : value;
  });
  return (
    <>
      <style>{toastStyles}</style>
      <div
        class={[
          "app-toast",
          props.class,
          {
            "app-toast--mention": Boolean(toast().mention),
            "app-toast--anchored": Boolean(anchor()),
            "app-toast--success": toast().severity === "success",
            "app-toast--info": toast().severity === "info",
            "app-toast--warning": toast().severity === "warning",
            "app-toast--error": toast().severity === "error",
            "app-toast--progress": toast().severity === "progress",
            "app-toast--avatar": Boolean(toast().avatar),
            "app-toast--action": Boolean(props.action) || hasAction(),
            "app-toast--single-row": !copy().description && toast().detail == null && singleRow(),
          },
        ]}
        data-active={props.active === false ? "false" : "true"}
        data-depth={props.depth}
        inert={props.open === false && (props.depth ?? 0) >= TOAST_VISIBLE_LIMIT}
        tabindex="-1"
        style={
          anchor()
            ? {
                "--app-toast-anchor-center": `${anchor()!.left + anchor()!.width / 2}px`,
                "--app-toast-anchor-top": `${anchor()!.top}px`,
                "--app-toast-anchor-width": `${anchor()!.width}px`,
              }
            : {}
        }
        role={toast().severity === "error" ? "alert" : "status"}
        aria-live={toast().severity === "error" ? "assertive" : "polite"}
        aria-atomic="true"
        onKeyDown={(event) => {
          if (event.key === "Escape" && props.onDismiss) {
            event.stopPropagation();
            dismiss("dismiss");
          }
        }}
        onTouchStart={(event) => {
          swipeStart = undefined;
          if (
            !props.onDismiss ||
            props.active === false ||
            event.touches.length !== 1 ||
            !(event.target instanceof Element) ||
            (event.target.closest("a, button, input, select, textarea, summary") &&
              !(toast().mention && event.target === actionElement))
          ) {
            return;
          }
          // Persistent notices use display: contents on the body; the actual
          // scrollable surface can be an expanded diagnostic farther inside it.
          for (
            let element: Element | null = event.target;
            element && element !== event.currentTarget;
            element = element.parentElement
          ) {
            if (
              element.scrollHeight > element.clientHeight &&
              /^(auto|scroll)$/.test(getComputedStyle(element).overflowY)
            ) {
              return;
            }
          }
          swipeStart = event.touches[0];
        }}
        onTouchMove={(event) => {
          const touch = event.touches[0];
          if (!swipeStart || !touch) {
            return;
          }
          if (event.touches.length !== 1 || !event.cancelable) {
            swipeStart = undefined;
            return;
          }
          const dy = touch.clientY - swipeStart.clientY;
          if (dy < -8 && -dy > Math.abs(touch.clientX - swipeStart.clientX)) {
            event.preventDefault();
          }
        }}
        onTouchEnd={(event) => {
          const start = swipeStart;
          swipeStart = undefined;
          const end = event.changedTouches[0];
          if (!start || !end || end.identifier !== start.identifier || props.active === false) {
            return;
          }
          const dy = end.clientY - start.clientY;
          if (dy <= -40 && -dy > Math.abs(end.clientX - start.clientX)) {
            event.preventDefault();
            dismiss("dismiss");
          }
        }}
        onTouchCancel={() => {
          swipeStart = undefined;
        }}
        onPointerEnter={() => {
          if (lane() === "anchored") {
            props.onHover?.(true);
          }
        }}
        onPointerLeave={() => {
          if (lane() === "anchored") {
            props.onHover?.(false);
          }
        }}
        onFocusIn={() => {
          if (lane() === "anchored") {
            props.onFocus?.(true);
          }
        }}
        onFocusOut={(event) => {
          if (lane() === "anchored") {
            props.onFocus?.(
              event.relatedTarget instanceof Node &&
                event.currentTarget.contains(event.relatedTarget),
            );
          }
        }}
        onTransitionEnd={(event) => {
          if (
            lane() === "anchored" &&
            event.target === event.currentTarget &&
            event.propertyName === "opacity"
          ) {
            props.onExit?.();
          }
        }}
      >
        {toast().mention ? (
          <Show when={toast().mention} keyed>
            {(item) => (
              <span class="app-toast__avatar" aria-hidden="true">
                <ViewerAvatar
                  user={{
                    id: item.senderProfileId,
                    identity: { type: "profile", id: item.senderProfileId },
                    name: item.senderLabel,
                    avatarUrl: item.senderAvatarUrl,
                    watchedSessions: [],
                  }}
                  markAsViewer={false}
                />
              </span>
            )}
          </Show>
        ) : toast().avatar ? (
          <span class="app-toast__avatar" aria-hidden="true">
            <AgentIdentityAvatar agent={toast().avatar!} />
          </span>
        ) : toast().severity ? (
          <span class="app-toast__icon" aria-hidden="true">
            <Icon name={SEVERITY_ICONS[toast().severity!]} />
          </span>
        ) : undefined}
        <div class="app-toast__content" ref={(element) => (contentElement = element)}>
          <div class="app-toast__body" ref={(element) => (bodyElement = element)}>
            <span class="app-toast__message" ref={(element) => (messageElement = element)}>
              <Show when={toast().mention} keyed fallback={message()}>
                {(item) => <MentionToastText item={item} />}
              </Show>
            </span>
            {copy().description ? " " : undefined}
            {copy().description ? (
              <span class="app-toast__description">{formatUiExternalText(copy().description)}</span>
            ) : undefined}
            <Show when={toast()} keyed>
              {(options) => (
                <ErrorDetails
                  error={options.detail}
                  action={props.detailAction}
                  label={props.detailLabel}
                />
              )}
            </Show>
          </div>
          {props.action}
          {!props.action && hasAction() ? (
            toast().actionHref ? (
              <a
                ref={(element) => (actionElement = element)}
                class={[
                  "app-toast__action",
                  { "app-toast__action--primary": toast().actionPrimary },
                ]}
                aria-label={toast().mention ? `${toast().actionLabel}: ${copy().title}` : undefined}
                href={toast().actionHref}
                onClick={(event) => {
                  const action = toast().onAction;
                  if (shouldHandleNavigationClick(event)) {
                    dismiss("action");
                  }
                  action?.(event);
                }}
                onAuxClick={(event) => toast().onAction?.(event)}
                onContextMenu={(event) => toast().onAction?.(event)}
              >
                {toast().actionLabel}
              </a>
            ) : (
              <button
                ref={(element) => (actionElement = element)}
                type="button"
                class={[
                  "app-toast__action",
                  { "app-toast__action--primary": toast().actionPrimary },
                ]}
                onClick={() => {
                  const action = toast().onAction;
                  dismiss("action");
                  action?.();
                }}
              >
                {toast().actionLabel}
              </button>
            )
          ) : undefined}
        </div>
        <Show when={props.onDismiss}>
          <button
            type="button"
            class="app-toast__dismiss"
            aria-label={props.dismissLabel ?? t("common.dismiss")}
            onClick={() => dismiss("dismiss")}
          >
            <Icon name="x" />
          </button>
        </Show>
      </div>
    </>
  );
}
