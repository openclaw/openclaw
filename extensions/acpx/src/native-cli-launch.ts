import { createAgentRegistry } from "acpx/agent-registry";

type NativeCliLaunch = {
  argv: readonly string[];
  /** Arguments the agent advertises for ACP terminal sign-in. */
  signInArgs: readonly string[];
};

// Antigravity CLI 1.5+ serves ACP itself (`agy acp`) with the CLI's own sign-in, so it
// needs no separate registry runtime, harness helper, or settings file. Presence on PATH
// selects it, like every other native agent, unless the agent's own registry launch is
// already installed: an existing standalone runtime keeps its separate sign-in.
const NATIVE_CLI_LAUNCHES: Readonly<Record<string, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"] },
};

/** Resolves a native agent's own CLI launch when the CLI is on PATH and the registry launch is not. */
export function resolveNativeCliLaunch(
  agentId: string,
): { argv: string[]; signInCommand: string[] } | undefined {
  const launch = Object.hasOwn(NATIVE_CLI_LAUNCHES, agentId) ? NATIVE_CLI_LAUNCHES[agentId] : null;
  if (!launch || createAgentRegistry().inspect(agentId)?.launch.kind === "installed") {
    return undefined;
  }
  const inspected = createAgentRegistry({ overrides: { [agentId]: [...launch.argv] } }).inspect(
    agentId,
  )?.launch;
  if (inspected?.kind !== "installed") {
    return undefined;
  }
  return {
    argv: inspected.argv,
    signInCommand: [...inspected.argv, ...launch.signInArgs],
  };
}

/** Native CLI launches for agents the person has not configured a command for. */
export function resolveNativeCliAgentDefaults(
  configured: Readonly<Record<string, unknown>>,
): Record<string, string[]> {
  const defaults: Record<string, string[]> = {};
  for (const agentId of Object.keys(NATIVE_CLI_LAUNCHES)) {
    if (Object.hasOwn(configured, agentId)) {
      continue;
    }
    const launch = resolveNativeCliLaunch(agentId);
    if (launch) {
      defaults[agentId] = launch.argv;
    }
  }
  return defaults;
}
