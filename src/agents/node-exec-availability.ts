import type { OpenClawConfig } from "../config/types.openclaw.js";
import { visibleNodes } from "../shared/ssh-nodes.js";
import { readNodeCatalog, resolveNodeIdFromList } from "./tools/nodes-utils.js";
import { resolveAgentSshNodes } from "./tools/ssh-nodes.js";

export async function loadNodeExecAvailability(signal?: AbortSignal) {
  const catalog = await readNodeCatalog({}, signal).catch(() => {
    signal?.throwIfAborted();
    return [];
  });
  signal?.throwIfAborted();
  return {
    cacheKey: JSON.stringify(
      catalog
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
    isAvailable: (node?: string, scope?: { config?: OpenClawConfig; agentId: string }): boolean => {
      try {
        const nodes = visibleNodes(catalog, resolveAgentSshNodes(scope?.config, scope?.agentId));
        const nodeId = node?.trim() ? resolveNodeIdFromList(nodes, node) : undefined;
        return nodes.some(
          (entry) =>
            (!nodeId || entry.nodeId === nodeId) &&
            (entry.connected === true || entry.nodeId.startsWith("ssh:")) &&
            entry.commands?.includes("system.run") === true,
        );
      } catch {
        return false;
      }
    },
  };
}
