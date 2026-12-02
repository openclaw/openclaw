import { createMemo, For, onSettled } from "solid-js";
import { listen } from "./reactive/listener.ts";
import { observeResize } from "./reactive/observers.ts";
import { ToastNotice } from "./toast-notice.tsx";
import { TOAST_LANES, type toastOwnerFor, type ToastEntry, type ToastPlacement } from "./toast.ts";

type ToastController = ReturnType<typeof toastOwnerFor>;

export function ToastView(props: {
  toasts: readonly ToastEntry[];
  open: readonly ToastPlacement[];
  owner: ToastController;
}) {
  const anchored = createMemo(() => props.toasts.filter((entry) => entry.lane === "anchored"));
  let lanes!: HTMLDivElement;
  onSettled(() => {
    const stacks = Array.from(lanes.children);
    let drawer: HTMLElement | null = null;
    const place = () => {
      const next = lanes.closest<HTMLElement>(".nav-drawer");
      if (next !== drawer) {
        drawer?.style.removeProperty("padding-top");
        drawer = next;
      }
      if (drawer) {
        const bottom = Math.max(0, ...stacks.map((stack) => stack.getBoundingClientRect().bottom));
        drawer.style.paddingTop = Math.max(0, bottom - drawer.getBoundingClientRect().top) + "px";
      }
    };
    const stopResize = observeResize(stacks, place);
    // A popover reopens in its new layer even if the stack did not change size.
    const stopMove = listen(lanes.parentElement!, "toggle", place);
    return () => {
      stopResize();
      stopMove();
      drawer?.style.removeProperty("padding-top");
    };
  });
  return (
    <>
      <div class="app-toast-lanes" ref={(element) => (lanes = element)}>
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
  return (
    <ToastNotice
      toast={props.entry.options}
      lane={props.entry.lane}
      active={props.entry.active}
      depth={props.entry.depth}
      open={props.open}
      onDismiss={
        props.entry.options.dismissible === false
          ? undefined
          : (reason) => props.owner.dismiss(props.entry.id, reason)
      }
      onHover={(hovered) => props.owner.hover("anchored", hovered)}
      onFocus={(focused) => props.owner.focus("anchored", focused)}
      onExit={() => props.owner.transitionEnd(props.entry.id)}
    />
  );
}
