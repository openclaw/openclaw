import { createRenderEffect } from "@solidjs/signals";

export function liveChecked(value: () => boolean) {
  let field: HTMLInputElement | undefined;
  let committed: boolean | undefined;
  const write = (next: boolean) => {
    if (field && field.checked !== next) {
      field.checked = next;
    }
  };
  createRenderEffect(value, (next) => {
    committed = next;
    write(next);
  });
  return (element: HTMLInputElement) => {
    field = element;
    if (committed !== undefined) {
      write(committed);
    }
  };
}
