import { createMemo, For } from "solid-js";
import { ToastNotice, type ToastFrameAttributes } from "./toast-notice.tsx";
import {
  resolveToastAnchorRect,
  TOAST_LANES,
  TOAST_VISIBLE_LIMIT,
  type toastOwnerFor,
  type ToastEntry,
  type ToastPlacement,
} from "./toast.ts";
import toastViewStyles from "../styles/toast-view.css?inline";

type ToastController = ReturnType<typeof toastOwnerFor>;

export function ToastView(props: {
  toasts: readonly ToastEntry[];
  open: readonly ToastPlacement[];
  owner: ToastController;
}) {
  const anchored = createMemo(() => props.toasts.filter((entry) => entry.lane === "anchored"));
  return (
    <>
      <style>{toastViewStyles}</style>
      <div class="app-toast-lanes">
        <For each={TOAST_LANES}>
          {(lane) => (
            <ToastStack
              lane={lane}
              entries={props.toasts.filter((entry) => entry.lane === lane)}
              open={props.open.includes(lane)}
              owner={props.owner}
            />
          )}
        </For>
      </div>
      <div
        ref={(element) => props.owner.laneElement("anchored", element)}
        class="app-toast-anchored"
      >
        <For each={anchored()} keyed={(entry) => entry.id}>
          {(entry) => <ToastCard entry={entry()} open={false} owner={props.owner} />}
        </For>
      </div>
    </>
  );
}

/** Newest in front; the next two peek behind it. Hover, focus or a tap opens the
 * stack into a list, and leaving closes it. */
function ToastStack(props: {
  lane: ToastPlacement;
  entries: readonly ToastEntry[];
  open: boolean;
  owner: ToastController;
}) {
  return (
    <div
      ref={(element) => props.owner.laneElement(props.lane, element)}
      class={["app-toast-lane", `app-toast-lane--${props.lane}`]}
      data-open={props.open ? "" : undefined}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") {
          props.owner.hover(props.lane, true);
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch") {
          props.owner.hover(props.lane, false);
        }
      }}
      onPointerDown={(event) => {
        if (event.pointerType === "touch") {
          props.owner.touch(props.lane);
        }
      }}
      onFocusIn={() => props.owner.focus(props.lane, true)}
      onFocusOut={(event) =>
        props.owner.focus(
          props.lane,
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget),
        )
      }
    >
      <For each={props.entries} keyed={(entry) => entry.id}>
        {(entry) => <ToastCard entry={entry()} open={props.open} owner={props.owner} />}
      </For>
    </div>
  );
}

function ToastCard(props: { entry: ToastEntry; open: boolean; owner: ToastController }) {
  const anchor = createMemo(() =>
    props.entry.lane === "anchored" ? resolveToastAnchorRect(props.entry.options.anchor) : null,
  );
  const frame: ToastFrameAttributes = {
    get inert() {
      return !props.open && (props.entry.depth ?? 0) >= TOAST_VISIBLE_LIMIT;
    },
    get style() {
      const rect = anchor();
      return rect
        ? {
            "--app-toast-anchor-center": `${rect.left + rect.width / 2}px`,
            "--app-toast-anchor-top": `${rect.top}px`,
            "--app-toast-anchor-width": `${rect.width}px`,
          }
        : {};
    },
    onPointerEnter: () => {
      if (props.entry.lane === "anchored") {
        props.owner.hover("anchored", true);
      }
    },
    onPointerLeave: () => {
      if (props.entry.lane === "anchored") {
        props.owner.hover("anchored", false);
      }
    },
    onFocusIn: () => {
      if (props.entry.lane === "anchored") {
        props.owner.focus("anchored", true);
      }
    },
    onFocusOut: (event) => {
      if (props.entry.lane === "anchored") {
        props.owner.focus(
          "anchored",
          event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget),
        );
      }
    },
    onTransitionEnd: (event) => {
      if (
        props.entry.lane === "anchored" &&
        event.target === event.currentTarget &&
        event.propertyName === "opacity"
      ) {
        props.owner.transitionEnd(props.entry.id);
      }
    },
  };
  return (
    <ToastNotice
      toast={props.entry.options}
      class={anchor() ? "app-toast--anchored" : undefined}
      frame={frame}
      active={props.entry.active}
      depth={props.entry.depth}
      onDismiss={
        props.entry.options.dismissible === false
          ? undefined
          : (reason) => props.owner.dismiss(props.entry.id, reason)
      }
    />
  );
}
