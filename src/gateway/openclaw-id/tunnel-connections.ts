type TunnelConnection = { peerKey: string; closed: AbortSignal };

export type RunOwnerConnections = () => ReadonlySet<string>;

const connections = new Map<string, TunnelConnection>();
let runOwners: RunOwnerConnections | undefined;

function prune(): void {
  if (!runOwners) {
    return;
  }
  let owners: ReadonlySet<string> | undefined;
  for (const [connId, entry] of connections) {
    if (!entry.closed.aborted) {
      continue;
    }
    owners ??= runOwners();
    if (!owners.has(connId)) {
      connections.delete(connId);
    }
  }
}

export function setOpenClawIdRunOwnerConnections(next: RunOwnerConnections | undefined): void {
  runOwners = next;
}

export function recordOpenClawIdTunnelConnection(
  connId: string,
  peerKey: string,
  closed: AbortSignal,
): void {
  prune();
  connections.set(connId, { peerKey, closed });
}

export function openclawIdTunnelConnectionsOf(peerKeys: readonly string[]): string[] {
  prune();
  const ids: string[] = [];
  for (const [connId, entry] of connections) {
    if (peerKeys.includes(entry.peerKey)) {
      ids.push(connId);
    }
  }
  return ids;
}

export function resetOpenClawIdTunnelConnectionsForTest(): void {
  connections.clear();
  runOwners = undefined;
}
