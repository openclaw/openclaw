import { createRequire } from "node:module";
import path from "node:path";
import { createAgentRegistry, resolveCanonicalAgentName } from "acpx/agent-registry";
import { renderAgentCommand, type AcpxAgentCommand } from "./command-line.js";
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
  return createAcpxRuntimeAgentRegistry(config.agents);
}

export function createAcpxRuntimeAgentRegistry(
  agents: Readonly<Record<string, AcpxAgentCommand>>,
  runtimeSource = import.meta.url,
) {
  const registry = createAgentRegistry({ overrides: withNativeCliLaunches(agents) });
  if (Object.hasOwn(agents, "pi")) {
    return registry;
  }
  const require = createRequire(runtimeSource);
  const piRegistry = createAgentRegistry({
    resolvePackageRoot: (name) => path.dirname(require.resolve(`${name}/package.json`)),
  });
  const managedPiCommand = () => [process.execPath, require.resolve("pi-acp")];
  return {
    ...registry,
    resolve(agentName: string) {
      return resolveCanonicalAgentName(agentName) === "pi"
        ? managedPiCommand()
        : registry.resolve(agentName);
    },
    inspect(agentId: string) {
      if (resolveCanonicalAgentName(agentId) !== "pi") {
        return registry.inspect(agentId);
      }
      const inspection = piRegistry.inspect(agentId);
      return inspection?.launch.kind === "installed"
        ? { ...inspection, launch: { kind: "installed" as const, argv: managedPiCommand() } }
        : inspection;
    },
  };
}

export function listAcpxNativeAgents(
  rawConfig: Record<string, unknown> | undefined,
  agents: readonly NativeAgentDescriptor[],
): AcpxNativeAgentStatus[] {
  const config = resolveAcpxPluginConfig({ rawConfig });
  const registry = createAcpxRuntimeAgentRegistry(config.agents);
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
