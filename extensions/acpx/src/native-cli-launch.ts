import { createAgentRegistry } from "acpx/agent-registry";
import {
  ANTIGRAVITY_ACP_ARGS,
  ANTIGRAVITY_CLI_BIN,
  resolveAntigravityAcpDefaultCommand,
} from "./antigravity-adapter.js";

type NativeCliLaunch = {
  argv: readonly string[];
  /** Arguments the agent advertises for ACP terminal sign-in. */
  signInArgs: readonly string[];
  /** Arguments that update a CLI too old to serve ACP. */
  updateArgs: readonly string[];
};

// Antigravity CLI 1.5+ serves ACP itself (`agy acp`) with the CLI's own sign-in, so it
// needs no separate registry runtime, harness helper, or settings file. Presence on PATH
// (or standard Windows %LOCALAPPDATA% install locations) selects it; the registry runtime is the fallback.
const NATIVE_CLI_LAUNCHES: Readonly<Record<string, NativeCliLaunch>> = {
  antigravity: {
    argv: [ANTIGRAVITY_CLI_BIN, ...ANTIGRAVITY_ACP_ARGS],
    signInArgs: ["--login"],
    updateArgs: ["update"],
  },
};

type ResolvedNativeCliLaunch = {
  argv: string[];
  signInCommand: string[];
  updateCommand: string[];
};

/** Resolves a native agent's own CLI launch from PATH or platform install locations. Never runs the CLI. */
export function resolveNativeCliLaunch(
  agentId: string,
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): ResolvedNativeCliLaunch | undefined {
  const launch = Object.hasOwn(NATIVE_CLI_LAUNCHES, agentId) ? NATIVE_CLI_LAUNCHES[agentId] : null;
  if (!launch) {
    return undefined;
  }
  const inspected = createAgentRegistry({ overrides: { [agentId]: [...launch.argv] } }).inspect(
    agentId,
  )?.launch;
  const argv =
    inspected?.kind === "installed"
      ? inspected.argv
      : agentId === "antigravity"
        ? resolveAntigravityAcpDefaultCommand({ env: options?.env, platform: options?.platform })
        : undefined;
  if (!argv?.length) {
    return undefined;
  }
  const [cli = ""] = argv;
  return {
    argv,
    signInCommand: [...argv, ...launch.signInArgs],
    updateCommand: [cli, ...launch.updateArgs],
  };
}

/**
 * Registry overrides with each native CLI launch the person has not replaced by a
 * configured command. Callers build a registry from it once and keep that registry.
 */
export function withNativeCliLaunches(
  configured: Readonly<Record<string, string | string[]>>,
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Record<string, string | string[]> {
  const overrides: Record<string, string | string[]> = {};
  for (const agentId of Object.keys(NATIVE_CLI_LAUNCHES)) {
    const launch = Object.hasOwn(configured, agentId)
      ? undefined
      : resolveNativeCliLaunch(agentId, options);
    if (launch) {
      overrides[agentId] = launch.argv;
    }
  }
  return { ...overrides, ...configured };
}
