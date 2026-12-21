import { createAgentRegistry } from "acpx/agent-registry";
import { renderAgentCommand } from "./command-line.js";
import { AcpxNativeAgentsSchema, type AcpxNativeAgentId } from "./config-schema.js";
import { resolveAcpxPluginConfig } from "./config.js";
import { resolveNativeCliLaunch, withNativeCliLaunches } from "./native-cli-launch.js";

type NativeAgentDescriptor = {
  id: AcpxNativeAgentId;
  name: string;
  runtimeId: string;
};

type AcpxNativeAgentStatus = NativeAgentDescriptor & {
  installation: "installed" | "missing" | "unverified";
  enabled: boolean;
  signInCommand?: string;
  updateCommand?: string;
};

export function isAcpxNativeAgentEnabled(flags: unknown, agent: AcpxNativeAgentId): boolean {
  return AcpxNativeAgentsSchema.parse(flags)?.[agent] !== false;
}

export function createAcpxAgentRegistry(rawConfig: unknown) {
  const config = resolveAcpxPluginConfig({ rawConfig });
  return createAgentRegistry({ overrides: withNativeCliLaunches(config.agents) });
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAgentRegistry({ overrides: withNativeCliLaunches(config.agents) });
  return agents.map((agent): AcpxNativeAgentStatus => {
    const cli = Object.hasOwn(config.agents, agent.id)
      ? undefined
      : resolveNativeCliLaunch(agent.id);
    return {
      ...agent,
      installation: cli
        ? "installed"
        : (registry.inspect(agent.id)?.launch.kind ??
          (agent.id === "throng" ? "missing" : "unverified")),
      enabled: isAcpxNativeAgentEnabled(rawConfig?.nativeAgents, agent.id),
      ...(cli
        ? {
            signInCommand: renderAgentCommand(cli.signInCommand),
            updateCommand: renderAgentCommand(cli.updateCommand),
          }
        : {}),
    };
  });
}
