import type { GatewayNodesConfig } from "../config/types.gateway.js";
import type { NodeListNode } from "./node-list-types.js";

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
