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
  /** Terminal command that signs the agent's own CLI in on the Gateway host. */
  signInCommand?: string;
  /** Terminal command that updates the agent's own CLI when it cannot serve ACP. */
  updateCommand?: string;
};

export function isAcpxNativeAgentEnabled(flags: unknown, agent: AcpxNativeAgentId): boolean {
  return AcpxNativeAgentsSchema.parse(flags)?.[agent] !== false;
}

export function resolveAcpxAgentOverrides(
  configured: Readonly<Record<string, string | string[]>>,
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Record<string, string | string[]> {
  return withNativeCliLaunches(configured, options);
}

export function createAcpxAgentRegistry(rawConfig: unknown) {
  const config = resolveAcpxPluginConfig({ rawConfig });
  return createAgentRegistry({ overrides: resolveAcpxAgentOverrides(config.agents) });
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAgentRegistry({
    overrides: resolveAcpxAgentOverrides(config.agents, options),
  });
  const enabled = AcpxNativeAgentsSchema.parse(rawConfig?.nativeAgents);
  return agents.map((agent): AcpxNativeAgentStatus => {
    // A configured command replaces the agent's own CLI launch.
    const cli = Object.hasOwn(config.agents, agent.id)
      ? undefined
      : resolveNativeCliLaunch(agent.id, options);
    return {
      ...agent,
      installation: cli ? "installed" : (registry.inspect(agent.id)?.launch.kind ?? "unverified"),
      enabled: enabled?.[agent.id] !== false,
      ...(cli
        ? {
            signInCommand: renderAgentCommand(cli.signInCommand),
            updateCommand: renderAgentCommand(cli.updateCommand),
          }
        : {}),
    };
  });
}
