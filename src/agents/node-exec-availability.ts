import { listNodes, resolveNodeIdFromList } from "./tools/nodes-utils.js";

export async function loadNodeExecAvailability(signal?: AbortSignal) {
  const nodes = await listNodes({}, signal).catch(() => {
    signal?.throwIfAborted();
    return [];
  });
  signal?.throwIfAborted();
  return {
    cacheKey: JSON.stringify(
      nodes
        .toSorted((a, b) => a.nodeId.localeCompare(b.nodeId))
        .map(({ nodeId, displayName, remoteIp, clientId, connected, commands }) => [
          nodeId,
          displayName,
          remoteIp,
          clientId,
          connected === true,
          commands?.includes("system.run") === true,
        ]),
    ),
    isAvailable: (node?: string): boolean => {
      try {
        const nodeId = node?.trim() ? resolveNodeIdFromList(nodes, node) : undefined;
        return nodes.some(
          (entry) =>
            (!nodeId || entry.nodeId === nodeId) &&
            entry.connected === true &&
            entry.commands?.includes("system.run") === true,
        );
      } catch {
        return false;
      }
    },
  };
}
