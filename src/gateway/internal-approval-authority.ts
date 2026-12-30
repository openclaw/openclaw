const internalApprovalGuards = new WeakSet<() => void>();

export function retainInternalApprovalCommitGuard<T extends () => void>(guard: T): T {
  internalApprovalGuards.add(guard);
  return guard;
}

export function isInternalApprovalCommitGuard(guard: (() => void) | undefined): boolean {
  return guard !== undefined && internalApprovalGuards.has(guard);
}
