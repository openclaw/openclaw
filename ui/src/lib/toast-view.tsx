import { createMemo, For, onSettled } from "solid-js";
import { ToastNotice } from "./toast-notice.tsx";
import { TOAST_LANES, type toastOwnerFor, type ToastEntry, type ToastPlacement } from "./toast.ts";

type ToastController = ReturnType<typeof toastOwnerFor>;

export function ToastView(props: {
  toasts: readonly ToastEntry[];
  open: readonly ToastPlacement[];
  owner: ToastController;
}) {
  let lanes!: HTMLDivElement;
  onSettled(() => {
    const shell = lanes.closest<HTMLElement>(".shell");
    const main = shell?.querySelector("main");
    if (!shell || !main || !props.toasts.some((entry) => entry.active && entry.options.updateRun)) {
      return undefined;
    }
    shell.dataset.updateStrip = "";
    const observer = new ResizeObserver(() => {
      shell.style.setProperty("--update-strip-top", `${main.getBoundingClientRect().top + 62}px`);
      shell.style.setProperty("--update-strip-height", `${lanes.offsetHeight}px`);
    });
    observer.observe(lanes);
    observer.observe(main);
    return () => {
      observer.disconnect();
      delete shell.dataset.updateStrip;
      shell.style.removeProperty("--update-strip-height");
      shell.style.removeProperty("--update-strip-top");
    };
  });
  const anchored = createMemo(() => props.toasts.filter((entry) => entry.lane === "anchored"));
  return (
    <>
      <div ref={(element) => (lanes = element)} class="app-toast-lanes">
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
