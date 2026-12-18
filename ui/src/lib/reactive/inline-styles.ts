import { createRenderEffect } from "solid-js";

type InlineStyles = Readonly<Record<string, string>> | undefined;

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
