import type { GatewayNodesConfig } from "../config/types.gateway.js";
import type { NodeListNode } from "./node-list-types.js";
import { resolveNodeIdFromCandidates, type NodeMatchCandidate } from "./node-match.js";

export const ALL_SSH_MACHINES = "*";

export function allowsSshMachine(allowed: readonly string[] | undefined, name: string): boolean {
  return allowed?.includes(ALL_SSH_MACHINES) === true || allowed?.includes(name) === true;
}

export function sshNodeId(name: string) {
  return `ssh:${encodeURIComponent(name)}`;
}

export function visibleNodes(nodes: NodeListNode[], ssh?: GatewayNodesConfig["ssh"]) {
  return nodes.filter(
    ({ nodeId, displayName }) =>
      !nodeId.startsWith("ssh:") ||
      (ssh && displayName && Object.hasOwn(ssh, displayName) && nodeId === sshNodeId(displayName)),
  );
}

export function matchesDeniedSshNode(
  visible: readonly NodeMatchCandidate[],
  denied: readonly NodeMatchCandidate[],
  query: string,
): boolean {
  return denied.some((node) => {
    try {
      return resolveNodeIdFromCandidates([...visible, node], query) === node.nodeId;
    } catch {
      return false;
    }
  });
}
