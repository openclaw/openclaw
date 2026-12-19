import { createRequire } from "node:module";
import path from "node:path";
import { createAgentRegistry } from "acpx/agent-registry";
import { renderAgentCommand } from "./command-line.js";
import { AcpxNativeAgentsSchema, type AcpxNativeAgentId } from "./config-schema.js";
import { resolveAcpxPluginConfig, resolveAcpxPluginRoot } from "./config.js";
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
  const registry = createAgentRegistry({ overrides: withNativeCliLaunches(config.agents) });
  return {
    ...registry,
    inspect(agentId: string) {
      if (agentId.trim().toLowerCase() !== "pi" || Object.hasOwn(config.agents, "pi")) {
        return registry.inspect(agentId);
      }
      const cli = createAgentRegistry({ overrides: { pi: ["pi"] } }).inspect("pi")?.launch;
      return createAgentRegistry({
        resolveExecutable: (command) =>
          command === "pi" && cli?.kind === "installed" ? cli.argv[0] : undefined,
        resolvePackageRoot: () => {
          const require = createRequire(path.join(resolveAcpxPluginRoot(), "package.json"));
          return path.dirname(require.resolve("pi-acp/package.json"));
        },
      }).inspect("pi");
    },
  };
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAcpxAgentRegistry(rawConfig);
  return agents.map((agent): AcpxNativeAgentStatus => {
    const cli = Object.hasOwn(config.agents, agent.id)
      ? undefined
      : resolveNativeCliLaunch(agent.id);
    return {
      ...agent,
      installation: cli ? "installed" : (registry.inspect(agent.id)?.launch.kind ?? "unverified"),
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
