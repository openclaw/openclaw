import { createRenderEffect } from "solid-js";

type InlineStyles = Readonly<Record<string, string>> | undefined;

/**
 * Two-phase ref that writes `styles()` as inline properties on its element and
 * removes the properties it wrote once they leave the record.
 *
 * Drag previews use it to give a live value only to the elements whose own rules
 * read it, instead of changing an inherited custom property on a large subtree.
 */
export function inlineStyles(styles: () => InlineStyles) {
  let node: HTMLElement | undefined;
  let written: readonly string[] = [];
  createRenderEffect(styles, (next) => {
    if (!node) {
      return;
    }
    for (const property of written) {
      if (next?.[property] === undefined) {
        node.style.removeProperty(property);
      }
    }
    const entries = Object.entries(next ?? {});
    for (const [property, value] of entries) {
      node.style.setProperty(property, value);
    }
    written = entries.map(([property]) => property);
  });
  return (element: HTMLElement) => {
    node = element;
  };
}
