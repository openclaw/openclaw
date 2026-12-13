import { createEffect } from "solid-js";

export function createPendingFocus<T>(
  read: () => T,
  policy: {
    requested: (next: T, previous: T | undefined) => boolean | undefined;
    ready?: (next: T) => boolean;
    focus: (next: T) => void;
  },
) {
  let pending = false;
  createEffect(read, (next, previous) => {
    pending = policy.requested(next, previous) ?? pending;
    if (!pending || policy.ready?.(next) === false) {
      return;
    }
    pending = false;
    policy.focus(next);
  });
}
