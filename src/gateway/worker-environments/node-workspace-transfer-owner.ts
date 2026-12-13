export type NodeWorkspaceTransferOwner = {
  credential: { ownerEpoch: number; sessionId: string | null } | undefined;
  environment: {
    ownerEpoch: number;
    provisionOperationId?: string;
    attachedSessionIds: string[];
    destroyRequestedAtMs: number | null;
    state: string;
    preparation?: { consumedAtMs: number | null } | null;
  };
};

export function isNodeWorkspaceTransferOwnerCurrent(
  binding: { ownerEpoch: number; sessionId: string | null; provisionOperationId?: string },
  owner: NodeWorkspaceTransferOwner | undefined,
): boolean {
  const environment = owner?.environment;
  const credential = owner?.credential;
  if (binding.sessionId === null) {
    return Boolean(
      environment &&
      (environment.state === "provisioning" ||
        (environment.state === "idle" && environment.preparation?.consumedAtMs === null)) &&
      environment.ownerEpoch === binding.ownerEpoch &&
      environment.destroyRequestedAtMs === null &&
      environment.attachedSessionIds.length === 0 &&
      binding.provisionOperationId &&
      environment.provisionOperationId === binding.provisionOperationId,
    );
  }
  // Credential deletion fences teardown before asynchronous tunnel stop; its RPC
  // admission expiry does not end workspace custody. Transfers have their own TTL.
  return Boolean(
    environment &&
    credential &&
    environment.state === "attached" &&
    environment.destroyRequestedAtMs === null &&
    environment.ownerEpoch === binding.ownerEpoch &&
    environment.attachedSessionIds.length === 1 &&
    environment.attachedSessionIds[0] === binding.sessionId &&
    credential.ownerEpoch === binding.ownerEpoch &&
    credential.sessionId === binding.sessionId,
  );
}
