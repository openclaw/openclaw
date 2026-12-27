import type { GatewayNodesConfig } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveNodeIdFromCandidates } from "../../shared/node-match.js";
import { allowsSshMachine, sshNodeId } from "../../shared/ssh-nodes.js";
import { readAgentConfigEntry, tryResolveSoleAgentId } from "../agent-scope-config.js";

export function resolveAgentSshNodes(config?: OpenClawConfig, agentId?: string) {
  const nodes = config?.gateway?.nodes?.ssh;
  if (!nodes) {
    return undefined;
  }
  const id = agentId ?? tryResolveSoleAgentId(config);
  const agent = id ? readAgentConfigEntry(config, id) : undefined;
  const allowed = agent?.tools?.exec?.allowMachines ?? config.tools?.exec?.allowMachines;
  return Object.fromEntries(
    Object.entries(nodes).filter(([name]) => allowsSshMachine(allowed, name)),
  );
}

export function isDeniedSshMachine(
  saved: GatewayNodesConfig["ssh"],
  allowed: GatewayNodesConfig["ssh"],
  query?: string,
): boolean {
  return Object.keys(saved ?? {}).some((name) => {
    if (!query?.trim() || Object.hasOwn(allowed ?? {}, name)) {
      return false;
    }
    try {
      resolveNodeIdFromCandidates([{ nodeId: sshNodeId(name), displayName: name }], query);
      return true;
    } catch {
      return false;
    }
  });
}

export function describeMissingSshAccess(
  config?: OpenClawConfig,
  agentId?: string,
): string | undefined {
  const isEmpty = (nodes?: object) => Object.keys(nodes ?? {}).length === 0;
  if (
    !config ||
    isEmpty(config.gateway?.nodes?.ssh) ||
    !isEmpty(resolveAgentSshNodes(config, agentId))
  ) {
    return undefined;
  }
  const id = agentId ?? tryResolveSoleAgentId(config) ?? "<agentId>";
  return `This agent has no access to saved SSH machines. An operator can grant it in agents.entries.${id}.tools.exec.allowMachines for this agent, or in tools.exec.allowMachines for every agent without its own list. Use machine names, or ["*"] for all saved machines. Do not retry SSH until access is granted.`;
}
