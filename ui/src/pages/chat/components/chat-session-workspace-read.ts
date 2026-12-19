import { createDeferred } from "@solidjs/signals";
import { createMemo } from "solid-js";
import type { SessionWorkspaceProps } from "./chat-sidebar-view-types.ts";

export function createSessionWorkspaceRead(workspace: () => SessionWorkspaceProps) {
  const owner = createMemo(() => workspace().readState);
  const result = createMemo(() => ({ pending: workspace().readResult }), {
    equals: (previous, next) => previous.pending === next.pending,
  });
  const error = createMemo(() => workspace().error);
  const location = createMemo(() =>
    JSON.stringify([
      workspace().sessionKey,
      workspace().connectionEpoch,
      workspace().browserPath,
      workspace().browserSearch,
    ]),
  );
  const scope = createMemo(() => ({ owner: owner(), location: location() }));
  const read = createDeferred(async () => {
    const state = owner();
    const pending = result().pending;
    const previousError = error();
    await pending;
    const message = state ? (state.error ?? state.artifacts?.error) : previousError;
    if (message) {
      throw new Error(message);
    }
    return null;
  });
  return { read, scope };
}
