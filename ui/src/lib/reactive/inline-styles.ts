import { createRenderEffect } from "solid-js";

type InlineStyles = Readonly<Record<string, string>> | undefined;

/**
 * Two-phase ref that writes `styles()` as inline properties on its element and
 * removes the properties it wrote once they leave the record.
 *
 * Drag previews use it to give a live value only to the elements whose own rules
 * read it, instead of changing an inherited custom property on a large subtree.
 */
export function inlineStyles(styles: (node: HTMLElement | undefined) => InlineStyles) {
  let node: HTMLElement | undefined;
  let previous: InlineStyles;
  createRenderEffect(
    () => styles(node),
    (next) => {
      if (!node) {
        return;
      }
      for (const property of Object.keys(previous ?? {})) {
        if (next?.[property] === undefined) {
          node.style.removeProperty(property);
        }
      }
      for (const [property, value] of Object.entries(next ?? {})) {
        node.style.setProperty(property, value);
      }
      previous = next;
    },
  );
  return (element: HTMLElement) => {
    node = element;
  };
}
