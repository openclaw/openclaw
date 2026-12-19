const reloadGuards = new Set<{ canReload: () => boolean; onBlocked: () => void }>();

export function registerControlUiReloadGuard(
  canReload: () => boolean,
  onBlocked: () => void,
): () => void {
  const guard = { canReload, onBlocked };
  reloadGuards.add(guard);
  return () => void reloadGuards.delete(guard);
}

export function canReloadControlUiDocument(reportBlock = false): boolean {
  const blocked = [...reloadGuards].find((guard) => !guard.canReload());
  if (blocked && reportBlock) {
    blocked.onBlocked();
  }
  return !blocked;
}
