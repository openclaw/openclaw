import { listen } from "../lib/reactive/listener.ts";

export type ReloadReason = "routine" | "required-update" | "refused-handshake";
type ReloadCheck = (reason: ReloadReason) => boolean;

type Guard = { canReload: ReloadCheck; onBlocked: () => void; announceUpdate?: boolean };
const reloadGuards = new Set<Guard>();

export function registerControlUiReloadGuard(
  canReload: ReloadCheck,
  onBlocked: () => void,
  announceUpdate?: boolean,
): () => void {
  const guard = { canReload, onBlocked, announceUpdate };
  reloadGuards.add(guard);
  return () => void reloadGuards.delete(guard);
}

export function canReloadControlUiDocument(
  reportBlock = false,
  reason: ReloadReason = "routine",
): boolean {
  const edits = [...reloadGuards].filter((guard) => !guard.canReload(reason));
  const blocked = reportBlock
    ? edits[0]
    : reason !== "routine" && edits.find((guard) => guard.announceUpdate);
  if (blocked) {
    if (edits.length > 1 && edits.some((edit) => edit.announceUpdate !== undefined)) {
      reloadGuards.delete(blocked);
      reloadGuards.add(blocked);
    }
    if (blocked.announceUpdate) {
      blocked.announceUpdate = false;
    }
    blocked.onBlocked();
  }
  return edits.length === 0;
}

export function guardControlUiEdits(
  hasEdits: () => boolean,
  onBlocked: () => void,
  announceUpdate?: boolean,
) {
  const release = registerControlUiReloadGuard(() => !hasEdits(), onBlocked, announceUpdate);
  if (typeof window === "undefined") {
    return release;
  }
  const stop = listen(window, "beforeunload", (event) => {
    if (hasEdits()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  return () => {
    release();
    stop();
  };
}
