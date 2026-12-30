export type ReloadReason = "routine" | "required-update" | "refused-handshake";
type ReloadCheck = (reason: ReloadReason) => boolean;

const reloadGuards = new Set<{ canReload: ReloadCheck; onBlocked: () => void }>();

export function registerControlUiReloadGuard(
  canReload: ReloadCheck,
  onBlocked: () => void,
): () => void {
  const guard = { canReload, onBlocked };
  reloadGuards.add(guard);
  return () => void reloadGuards.delete(guard);
}

export function canReloadControlUiDocument(
  reportBlock = false,
  reason: ReloadReason = "routine",
): boolean {
  const blocked = [...reloadGuards].find((guard) => !guard.canReload(reason));
  if (blocked && reportBlock) {
    blocked.onBlocked();
  }
  return !blocked;
}
