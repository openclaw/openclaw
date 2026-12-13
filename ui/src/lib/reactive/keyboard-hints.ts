import { keyboardHints } from "../keyboard-hints.ts";
import { createSharedSourceProjection } from "./shared-owner-projection.ts";

export const keyboardHintsVisible = createSharedSourceProjection({
  read: (owner: typeof keyboardHints) => owner.visible(),
  subscribe: (owner, notify) => owner.subscribe(notify),
})(keyboardHints).read;
