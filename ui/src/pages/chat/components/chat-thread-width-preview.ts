import { createSignal } from "solid-js";
import { inlineStyles } from "../../../lib/reactive/inline-styles.ts";

/**
 * Live reading-column width while the composer width edge is dragged.
 *
 * The `.chat` or `.new-session-page` root publishes the width through the inherited
 * `--chat-thread-max-width`. Changing it there restyles every element in the pane,
 * including the whole transcript. During a drag, the width goes only to the elements
 * whose own rules read it. The saved width reaches the root on release.
 *
 * Every element whose own rules read `var(--chat-thread-max-width)` inside a root
 * binds `chatThreadWidthReader()`. A missing reader keeps its old width until release.
 * The transcript column holds every message, so it binds the non-inherited
 * `max-width` its only rule computes (composer-surface.css) instead of the variable.
 */
const ROOTS = ".chat, .new-session-page";

// One pointer drives at most one width drag at a time.
const [preview, setPreview] = createSignal<{ root: Element; width: number }>();
export { setPreview as previewChatThreadWidth };

/** Ref for an element whose own rules read the reading-column width. */
export function chatThreadWidthReader(
  property: "--chat-thread-max-width" | "max-width" = "--chat-thread-max-width",
) {
  let node: HTMLElement | undefined;
  const ref = inlineStyles(() => {
    const current = preview();
    // Other `.chat` panes, such as board siblings, keep their own width.
    return current && node?.closest(ROOTS) === current.root
      ? { [property]: `${current.width}px` }
      : undefined;
  });
  return (element: HTMLElement) => {
    node = element;
    ref(element);
  };
}
