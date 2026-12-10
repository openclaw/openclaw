import { listAgentEntries } from "../agents/agent-scope-config.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import {
  formatPodmanNetworkBlockedMessage,
  getBlockedNetworkModeReason,
} from "../agents/sandbox/network-mode.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

export async function offerSandboxNetworkRepair(params: {
  config: OpenClawConfig;
  prompter?: DoctorPrompter;
}) {
  let config = params.config;
  const changes: string[] = [];
  const warnings: string[] = [];
  const reported = new Set<string>();
  for (const agentId of [undefined, ...listAgentEntries(config).map((entry) => entry.id)]) {
    const sandbox = resolveSandboxConfigForAgent(config, agentId);
    if (
      getBlockedNetworkModeReason({
        network: sandbox.docker.network,
        backend: sandbox.backend,
        allowDangerousNetworkMode: sandbox.dangerous_network_mode,
      }) !== "podman_host_loopback"
    ) {
      continue;
    }
    const inherited = config.agents?.defaults?.sandbox;
    const own = agentId ? config.agents?.entries?.[agentId]?.sandbox : undefined;
    const defaults =
      agentId === undefined ||
      sandbox.scope === "shared" ||
      (own?.docker?.network === undefined &&
        own?.dangerous_network_mode === undefined &&
        inherited?.backend?.trim() === "podman");
    const targetAgentId = defaults ? undefined : agentId;
    const path =
      targetAgentId === undefined
        ? "agents.defaults.sandbox"
        : `agents.entries.${targetAgentId}.sandbox`;
    if (reported.has(path)) {
      continue;
    }
    reported.add(path);
    const message = formatPodmanNetworkBlockedMessage(sandbox.docker.network);
    const inheritedWarning =
      targetAgentId === undefined
        ? " This also allows every agent that inherits this setting to use any of these host-access modes."
        : "";
    if (
      !params.prompter?.repairMode.canPrompt ||
      params.prompter.repairMode.updateInProgress ||
      !(await params.prompter.confirmRuntimeRepair({
        message: `${message}${inheritedWarning} Keep this network and set ${path}.dangerous_network_mode=true?`,
        initialValue: false,
        requiresInteractiveConfirmation: true,
      }))
    ) {
      warnings.push(message);
      continue;
    }
    config = structuredClone(config);
    const agents = (config.agents ??= {});
    const target =
      targetAgentId === undefined
        ? (agents.defaults ??= {})
        : ((agents.entries ??= {})[targetAgentId] ??= {});
    (target.sandbox ??= {}).dangerous_network_mode = true;
    changes.push(
      `Set ${path}.dangerous_network_mode=true; kept network "${sandbox.docker.network}".`,
    );
  }
  return { config, changes, warnings: [...new Set(warnings)] };
}
