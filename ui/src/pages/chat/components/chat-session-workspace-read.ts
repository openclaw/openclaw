import { createDeferred } from "@solidjs/signals";
import { createMemo } from "solid-js";
import { createScrollPosition } from "../../../lib/reactive/scroll-state.ts";
import { sessionWorkspaceFileKey } from "../../../lib/sessions/workspace.ts";
import type { SessionWorkspaceProps } from "./chat-sidebar-view-types.ts";

export function createSessionWorkspaceRead(workspace: () => SessionWorkspaceProps) {
  const owner = createMemo(() => workspace().readState);
  const result = createMemo(() => ({ pending: workspace().readResult }), {
    equals: (previous, next) => previous.pending === next.pending,
  });
  const error = createMemo(() => workspace().error);
  const inlineError = createMemo(() => {
    const current = workspace();
    return current.presentation === "mobile" &&
      current.list?.browser &&
      current.readState?.errorOwner === current.list.browser
      ? current.error
      : null;
  });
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
    const inline = inlineError();
    await pending;
    const message = state ? (state.error ?? state.artifacts?.error) : previousError;
    if (message && message !== inline) {
      throw new Error(message);
    }
    return null;
  });
  return { read, scope, inlineError };
}

export function createWorkspaceReveal<Row extends HTMLElement>(
  workspace: () => SessionWorkspaceProps,
  viewport: () => HTMLElement | null | undefined,
) {
  const rows = new Map<string, Row>();
  const path = createMemo(() => {
    const current = workspace();
    const target = current.list?.revealPath;
    return target &&
      current.activeId ===
        sessionWorkspaceFileKey(current.sessionKey, current.list?.root, target) &&
      !current.browserSearch
      ? target
      : undefined;
  });
  createScrollPosition(
    () => {
      const target = path();
      return {
        reveal:
          target && viewport()
            ? { identity: [viewport(), target], target: () => rows.get(target) }
            : undefined,
      };
    },
    { region: () => viewport()!, revealTiming: "animation-frame" },
  );
  const register = (key: string, row: Row) => {
    rows.set(key, row);
    return () => {
      if (rows.get(key) === row) {
        rows.delete(key);
      }
    };
  };
  return { path, register, rows };
}
