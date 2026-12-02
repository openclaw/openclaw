import { createAgentRegistry } from "acpx/agent-registry";
import type { AcpxNativeAgentId } from "./config-schema.js";

type NativeCliLaunch = {
  argv: readonly string[];
  /** Arguments the agent advertises for ACP terminal sign-in. */
  signInArgs: readonly string[];
};

// Antigravity CLI 1.5+ serves ACP itself (`agy acp`) with the CLI's own sign-in, so it
// needs no separate registry runtime, harness helper, or settings file. Like every other
// native agent, presence on PATH selects it; ACP discovery reports a CLI that cannot serve.
const NATIVE_CLI_LAUNCHES: Partial<Record<AcpxNativeAgentId, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"] },
};

/** Resolves a native agent's own CLI launch when the CLI is on PATH. */
export function resolveNativeCliLaunch(
  agentId: string,
): { argv: string[]; signInCommand: string[] } | undefined {
  const launch = NATIVE_CLI_LAUNCHES[agentId as AcpxNativeAgentId];
  if (!launch) {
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
