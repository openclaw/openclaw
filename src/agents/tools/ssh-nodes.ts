import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readAgentConfigEntry, tryResolveSoleAgentId } from "../agent-scope-config.js";

export function resolveAgentSshNodes(config?: OpenClawConfig, agentId?: string) {
  const nodes = config?.gateway?.nodes?.ssh;
  if (!nodes || !config?.agents?.entries) {
    return nodes;
  }
  const id = agentId ?? tryResolveSoleAgentId(config);
  const agent = id && readAgentConfigEntry(config, id);
  if (!agent) {
    return undefined;
  }
  const allowed = agent.tools?.exec?.allowMachines;
  return allowed
    ? Object.fromEntries(Object.entries(nodes).filter(([name]) => allowed.includes(name)))
    : nodes;
}
