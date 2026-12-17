import { createEffect } from "solid-js";

export function attachmentAdmissionRef(
  read: () => ((element: Element | undefined) => void) | undefined,
) {
  let element: Element;
  createEffect(read, (notify) => {
    notify?.(element);
    return () => notify?.(undefined);
  });
  return (node: Element) => (element = node);
}
