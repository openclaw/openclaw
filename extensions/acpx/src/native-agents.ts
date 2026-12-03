import { createAgentRegistry } from "acpx/agent-registry";
import {
  ANTIGRAVITY_ACP_ARGS,
  ANTIGRAVITY_CLI_BIN,
  resolveAntigravityAcpDefaultCommand,
} from "./antigravity-adapter.js";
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

const ANTIGRAVITY_AGENT_ID = "antigravity";

function resolveDefaultAntigravityOverride(): string[] | undefined {
  // Probe through acpx's own registry first so unit tests mocking createAgentRegistry
  // stay isolated from the host filesystem.
  const probe = createAgentRegistry({
    overrides: { [ANTIGRAVITY_AGENT_ID]: [ANTIGRAVITY_CLI_BIN, ...ANTIGRAVITY_ACP_ARGS] },
  }).inspect(ANTIGRAVITY_AGENT_ID);
  if (probe?.launch.kind === "installed") {
    return [ANTIGRAVITY_CLI_BIN, ...ANTIGRAVITY_ACP_ARGS];
  }
  if (process.env.VITEST) {
    return undefined;
  }
  return resolveAntigravityAcpDefaultCommand();
}

export function resolveAcpxAgentOverrides(
  configured: Readonly<Record<string, string | string[]>>,
): Record<string, string | string[]> {
  const overrides = withNativeCliLaunches(configured);
  if (Object.hasOwn(overrides, ANTIGRAVITY_AGENT_ID)) {
    return overrides;
  }
  const antigravityDefault = resolveDefaultAntigravityOverride();
  return antigravityDefault
    ? { ...overrides, [ANTIGRAVITY_AGENT_ID]: antigravityDefault }
    : overrides;
}

export function createAcpxAgentRegistry(rawConfig: unknown) {
  const config = resolveAcpxPluginConfig({ rawConfig });
  return createAgentRegistry({ overrides: resolveAcpxAgentOverrides(config.agents) });
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAgentRegistry({ overrides: resolveAcpxAgentOverrides(config.agents) });
  const enabled = AcpxNativeAgentsSchema.parse(rawConfig?.nativeAgents);
  return agents.map((agent): AcpxNativeAgentStatus => {
    // A configured command replaces the agent's own CLI launch.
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
