import { createMemo, createSignal, lazy, onSettled, Show } from "solid-js";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { listen } from "../../../lib/reactive/listener.ts";

export type ComposerWidthOptions = {
  chatMessageMaxWidth?: string | null;
  onComposerWidthChange?: (value: string | undefined) => void;
  getTranscriptElement?: () => HTMLElement | null;
};

try {
  CSS.registerProperty({
    name: "--chat-thread-inline-inset",
    syntax: "<length>",
    inherits: true,
    initialValue: "0px",
  });
} catch {}

export function transcriptColumnWidth(transcript: HTMLElement) {
  const style = getComputedStyle(transcript);
  const column =
    transcript.clientWidth -
    (Number.parseFloat(style.getPropertyValue("--chat-details-space")) || 0);
  return column - 2 * Number.parseFloat(style.getPropertyValue("--chat-thread-inline-inset"));
}

function ColumnCap(props: {
  transcript: () => HTMLElement | null | undefined;
  shell: () => HTMLElement | undefined;
}) {
  // Effects re-run whenever their input recomputes, even to the same value, and
  // the parent passes new options on every commit. Compare the element so only a
  // new transcript measures synchronously.
  const transcript = createMemo(() => props.transcript());
  const cap = () => {
    const element = transcript();
    props
      .shell()
      ?.style.setProperty(
        "max-width",
        element?.isConnected
          ? `min(var(--chat-thread-max-width), max(48rem, ${transcriptColumnWidth(element)}px))`
          : null,
      );
  };
  const schedule = createLayoutMeasurement(transcript, cap, {
    targets: (element) =>
      [props.shell(), element].filter((node): node is HTMLElement => Boolean(node)),
    changeTiming: "sync",
  });
  onSettled(() => {
    schedule();
    const stopResize = listen(window, "resize", cap);
    return () => {
      stopResize();
      props.shell()?.style.removeProperty("max-width");
    };
  });
  return null;
}

const ResizeEdge = lazy(() => import("./chat-composer-width-edge.tsx"), { export: "ResizeEdge" });
const [ready, setReady] = createSignal(false);
export const prepareComposerWidthEdge = () =>
  ResizeEdge.preload().then(
    () => setReady(true),
    () => undefined,
  );

export function ComposerWidthEdge(props: {
  options: () => ComposerWidthOptions;
  shell?: () => HTMLElement | undefined;
}) {
  return (
    <Show when={props.options().onComposerWidthChange}>
      <Show when={props.options().chatMessageMaxWidth}>
        <ColumnCap
          transcript={() => props.options().getTranscriptElement?.()}
          shell={() => props.shell?.()}
        />
      </Show>
      <Show when={ready()}>
        <ResizeEdge options={props.options} />
      </Show>
    </Show>
  );
}
