import { createSignal } from "solid-js";
import { inlineStyles } from "../lib/reactive/inline-styles.ts";

export const [shellNavPreviewWidth, previewShellNavWidth] = createSignal<number>();

export function shellNavWidthReader(
  style: (px: string) => Readonly<Record<string, string>> = (px) => ({ "--shell-nav-width": px }),
) {
  return inlineStyles(() => {
    const current = shellNavPreviewWidth();
    return current === undefined ? undefined : style(`${current}px`);
  });
}
