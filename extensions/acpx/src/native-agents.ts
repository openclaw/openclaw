import { createAgentRegistry } from "acpx/agent-registry";
import { renderAgentCommand } from "./command-line.js";
import { AcpxNativeAgentsSchema, type AcpxNativeAgentId } from "./config-schema.js";
import { resolveAcpxPluginConfig } from "./config.js";
import { resolveNativeCliLaunch } from "./native-cli-launch.js";

type NativeAgentDescriptor = {
  id: AcpxNativeAgentId;
  name: string;
  runtimeId: string;
};

type AcpxNativeAgentStatus = NativeAgentDescriptor & {
  installation: "installed" | "missing" | "unverified";
  enabled: boolean;
  /** Terminal command that signs the agent's own CLI in on the Gateway host. */
  signInCommand?: string;
};

export function isAcpxNativeAgentEnabled(flags: unknown, agent: AcpxNativeAgentId): boolean {
  return AcpxNativeAgentsSchema.parse(flags)?.[agent] !== false;
}

export function createAcpxAgentRegistry(rawConfig: unknown) {
  const config = resolveAcpxPluginConfig({ rawConfig });
  return createAgentRegistry({ overrides: config.agents });
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAgentRegistry({ overrides: config.agents });
  const enabled = AcpxNativeAgentsSchema.parse(rawConfig?.nativeAgents);
  return agents.map((agent): AcpxNativeAgentStatus => {
    const cliLaunch = resolveNativeCliLaunch(agent.id);
    const launch = config.agents[agent.id];
    const usesCli =
      cliLaunch !== undefined &&
      Array.isArray(launch) &&
      launch.join("\0") === cliLaunch.argv.join("\0");
    return {
      ...agent,
      installation: registry.inspect(agent.id)?.launch.kind ?? "unverified",
      enabled: enabled?.[agent.id] !== false,
      ...(usesCli ? { signInCommand: renderAgentCommand(cliLaunch.signInCommand) } : {}),
    };
  });
}
