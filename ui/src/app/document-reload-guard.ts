export type ReloadReason = "routine" | "required-update" | "refused-handshake";
type Guard = { canReload: () => boolean; onBlocked: () => void; draft?: true };

const reloadGuards = new Set<Guard>();

export function registerControlUiReloadGuard(
  canReload: () => boolean,
  onBlocked: () => void,
  options?: { draft: true },
): () => void {
  const guard = { canReload, onBlocked, ...options };
  reloadGuards.add(guard);
  return () => void reloadGuards.delete(guard);
}

export function canReloadControlUiDocument(
  reportBlock = false,
  reason: ReloadReason = "routine",
): boolean {
  const blocked = [...reloadGuards].find(
    (guard) => !(guard.draft && reason === "required-update") && !guard.canReload(),
  );
  if (blocked && reportBlock) {
    blocked.onBlocked();
  }
  return !blocked;
}
