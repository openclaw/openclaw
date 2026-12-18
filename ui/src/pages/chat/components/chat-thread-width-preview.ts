import { createSignal } from "solid-js";
import { inlineStyles } from "../../../lib/reactive/inline-styles.ts";

const ROOTS = ".chat, .new-session-page";

const [preview, setPreview] = createSignal<{ root: Element; width: number }>();
export { setPreview as previewChatThreadWidth };

export function chatThreadWidthReader(
  property: "--chat-thread-max-width" | "max-width" = "--chat-thread-max-width",
) {
  return inlineStyles((node) => {
    const current = preview();
    return current && node?.closest(ROOTS) === current.root
      ? { [property]: `${current.width}px` }
      : undefined;
  });
}
