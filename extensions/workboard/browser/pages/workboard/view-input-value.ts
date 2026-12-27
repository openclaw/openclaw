import { createEffect } from "solid-js";

export function liveInputValue(read: () => string) {
  let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | undefined;
  createEffect(read, (value) => {
    if (input && input.value !== value) {
      input.value = value;
    }
  });
  return (element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => {
    input = element;
  };
}
