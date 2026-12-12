import { createAgentRegistry } from "acpx/agent-registry";

type NativeCliLaunch = {
  argv: readonly string[];
  /** Arguments the agent advertises for ACP terminal sign-in. */
  signInArgs: readonly string[];
  /** Arguments that update a CLI too old to serve ACP. */
  updateArgs: readonly string[];
};

// Antigravity CLI 1.5+ serves ACP itself (`agy acp`) with the CLI's own sign-in, so it
// needs no separate registry runtime, harness helper, or settings file. Presence on PATH
// selects it, like every other native agent; the registry runtime is the fallback.
const NATIVE_CLI_LAUNCHES: Readonly<Record<string, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"], updateArgs: ["update"] },
};

type ResolvedNativeCliLaunch = {
  argv: string[];
  signInCommand: string[];
  updateCommand: string[];
};

/** Resolves a native agent's own CLI launch when the CLI is on PATH. Never runs the CLI. */
export function resolveNativeCliLaunch(agentId: string): ResolvedNativeCliLaunch | undefined {
  const launch = Object.hasOwn(NATIVE_CLI_LAUNCHES, agentId) ? NATIVE_CLI_LAUNCHES[agentId] : null;
  if (!launch) {
    return undefined;
  }
  const inspected = createAgentRegistry({ overrides: { [agentId]: [...launch.argv] } }).inspect(
    agentId,
  )?.launch;
  if (inspected?.kind !== "installed") {
    return undefined;
  }
  const [cli = ""] = inspected.argv;
  return {
    argv: inspected.argv,
    signInCommand: [...inspected.argv, ...launch.signInArgs],
    updateCommand: [cli, ...launch.updateArgs],
  };
}

/**
 * Registry overrides with each native CLI launch the person has not replaced by a
 * configured command. Callers build a registry from it once and keep that registry.
 */
export function withNativeCliLaunches(
  configured: Readonly<Record<string, string | string[]>>,
): Record<string, string | string[]> {
  const overrides: Record<string, string | string[]> = {};
  for (const agentId of Object.keys(NATIVE_CLI_LAUNCHES)) {
    const launch = Object.hasOwn(configured, agentId) ? undefined : resolveNativeCliLaunch(agentId);
    if (launch) {
      overrides[agentId] = launch.argv;
    }
  }
  return { vibe: ["vibe-acp"], ...overrides, ...configured };
}
