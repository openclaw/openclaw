import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createAgentRegistry } from "acpx/agent-registry";
import type { AcpxNativeAgentId } from "./config-schema.js";

type NativeCliLaunch = {
  argv: readonly string[];
  /** Arguments the agent advertises for ACP terminal sign-in. */
  signInArgs: readonly string[];
};

// Antigravity CLI 1.5+ serves ACP itself (`agy acp`) with the CLI's own sign-in, so it
// needs no separate registry runtime, harness helper, or settings file.
const NATIVE_CLI_LAUNCHES: Partial<Record<AcpxNativeAgentId, NativeCliLaunch>> = {
  antigravity: { argv: ["agy", "acp"], signInArgs: ["--login"] },
};

const PROBE_TIMEOUT_MS = 5_000;
const INITIALIZE_REQUEST = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: {} },
})}\n`;
const probeResults = new Map<string, boolean>();

function answersInitialize(argv: readonly string[]): boolean {
  const [command = "", ...args] = argv;
  const stat = fs.statSync(command, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  const key = [...argv, String(stat.mtimeMs), String(stat.size)].join("\0");
  const cached = probeResults.get(key);
  if (cached !== undefined) {
    return cached;
  }
  // An older CLI without the `acp` command exits with an error instead of answering.
  const result = spawnSync(command, args, {
    input: INITIALIZE_REQUEST,
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  const answered = (result.stdout ?? "").split("\n").some((line) => {
    try {
      const message = JSON.parse(line) as { id?: unknown; result?: { protocolVersion?: unknown } };
      return message.id === 1 && typeof message.result?.protocolVersion === "number";
    } catch {
      return false;
    }
  });
  probeResults.set(key, answered);
  return answered;
}

/** Resolves a native agent's own CLI launch when the CLI is installed and answers ACP. */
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
  if (inspected?.kind !== "installed" || !answersInitialize(inspected.argv)) {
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
