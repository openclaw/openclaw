import { createAgentRegistry } from "acpx/agent-registry";
import { resolveBundledThrongLaunch } from "./throng-verification.js";

type NativeCliLaunch = {
  argv: readonly string[];
  signInArgs: readonly string[];
  updateArgs: readonly string[];
};

const NATIVE_CLI_LAUNCHES: Readonly<Record<string, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"], updateArgs: ["update"] },
};

type ResolvedNativeCliLaunch = {
  argv: string[];
  signInCommand: string[];
  updateCommand: string[];
};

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
  if (!Object.hasOwn(configured, "throng")) {
    const throng = resolveBundledThrongLaunch();
    if (throng) {
      overrides.throng = throng;
    }
  }
  return { ...overrides, ...configured };
}
