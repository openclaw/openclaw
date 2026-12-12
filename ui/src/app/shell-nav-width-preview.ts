import { createSignal } from "solid-js";
import { inlineStyles } from "../lib/reactive/inline-styles.ts";

/**
 * Live sidebar width while the divider is dragged.
 *
 * `.shell` publishes the width through inherited custom properties. Changing one of
 * them restyles every element in the shell, which costs most of a frame on a long
 * chat. During a drag, the width goes only to the elements that read it while the
 * sidebar is expanded. `.shell` receives the new width once, on release.
 *
 * Every element whose own rules read `var(--shell-nav-width)` while the sidebar is
 * expanded binds a reader. A missing reader lags until release.
 */
/** The shell column width being dragged, including the rail. */
export const [shellNavPreviewWidth, previewShellNavWidth] = createSignal<number>();

/** Ref for an element that reads the sidebar width; `style` maps it to properties. */
export function shellNavWidthReader(
  style: (px: string) => Readonly<Record<string, string>> = (px) => ({ "--shell-nav-width": px }),
) {
  return inlineStyles(() => {
    const current = shellNavPreviewWidth();
    return current === undefined ? undefined : style(`${current}px`);
  });
}
