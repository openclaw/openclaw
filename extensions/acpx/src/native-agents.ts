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
  return createNativeRegistry(config.agents);
}

function createNativeRegistry(agents: ReturnType<typeof resolveAcpxPluginConfig>["agents"]) {
  // Until acpx registers Vibe, keep the fallback out of classic ACP session lookup.
  return createAgentRegistry({
    overrides: { vibe: ["vibe-acp"], ...withNativeCliLaunches(agents) },
  });
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createNativeRegistry(config.agents);
  const enabled = AcpxNativeAgentsSchema.parse(rawConfig?.nativeAgents);
  return agents.map((agent): AcpxNativeAgentStatus => {
    const cli = Object.hasOwn(config.agents, agent.id)
      ? undefined
      : resolveNativeCliLaunch(agent.id);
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
