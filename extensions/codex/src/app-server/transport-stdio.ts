import path from "node:path";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-registration";
import {
  resolveLaunchableNodePath,
  trySpawnDetachedBrokerStdio,
} from "openclaw/plugin-sdk/process-runtime";
import {
  materializeWindowsSpawnProgram,
  resolveWindowsSpawnProgram,
  type WindowsSpawnInvocation,
} from "openclaw/plugin-sdk/windows-spawn";
import type { CodexTimeoutConfig } from "./config-contracts.shared.js";
import { appendCodexGitConfigParameters } from "./config-utils.js";
import type { CodexAppServerStartOptions } from "./config.js";
import { normalizeCodexAppServerArgs } from "./launch-args.js";
import {
  isManagedCodexScript,
  needsHostNode,
  resolveManagedCodexNativeCommand,
} from "./managed-binary.js";
import { observeManagedCodexLauncherFailure } from "./managed-launcher-failure.js";
import { getCodexAppServerSpawnFailure, recordCodexAppServerSpawnFailure } from "./spawn-error.js";
import { spawnCodexStdio, type CodexStdioChild } from "./stdio-worker.js";
import { prepareCodexAppServerProcessRegistration } from "./transport-process-registration.js";
import { closeCodexAppServerTransportAndWait, type CodexAppServerTransport } from "./transport.js";

const UNSAFE_ENVIRONMENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RUNTIME_INJECTION_ENVIRONMENT_KEYS = new Set([
  "NODE_PATH",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
]);
let reportedMissingBroker = false;

export function resolveCodexAppServerSpawnInvocation(
  options: CodexAppServerStartOptions,
  env: NodeJS.ProcessEnv,
): WindowsSpawnInvocation {
  if (options.commandSource === "managed") {
    throw new Error("Managed Codex app-server start options must be resolved before spawn.");
  }
  const program = resolveWindowsSpawnProgram({
    command: options.command,
    platform: process.platform,
    env,
    execPath: process.execPath,
    packageName: "@openai/codex",
  });
  const args = normalizeCodexAppServerArgs(options.args);
  const resolved = materializeWindowsSpawnProgram(program, args);
  if (
    options.commandSource === "resolved-managed" &&
    resolved.resolution === "direct" &&
    isManagedCodexScript(resolved.command)
  ) {
    if (!options.managedNodePath && needsHostNode(resolved.command)) {
      throw new Error(
        `OpenClaw couldn’t find a supported Node.js runtime for ${resolved.command}. Install Node.js or a native Codex binary.`,
      );
    }
    return {
      ...resolved,
      command: options.managedNodePath ?? resolveLaunchableNodePath(),
      argv: [resolved.command, ...resolved.argv],
      resolution: "node-entrypoint",
    };
  }
  return resolved;
}

export function resolveCodexAppServerSpawnEnv(
  options: Pick<
    CodexAppServerStartOptions,
    "env" | "clearEnv" | "managedGitConfigParameters" | "managedNodePath"
  >,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = Object.create(null) as NodeJS.ProcessEnv;
  for (const source of [baseEnv, options.env ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (!UNSAFE_ENVIRONMENT_KEYS.has(key)) {
        env[key] = value;
      }
    }
  }
  const normalizeKey = (key: string) => (platform === "win32" ? key.toLowerCase() : key);
  const keysToClear = new Set(
    (options.clearEnv ?? []).map((key) => normalizeKey(key.trim())).filter(Boolean),
  );
  for (const key of Object.keys(env)) {
    const upperKey = key.toUpperCase();
    const runtimeInjection =
      RUNTIME_INJECTION_ENVIRONMENT_KEYS.has(upperKey) || upperKey.startsWith("DYLD_");
    if (keysToClear.has(normalizeKey(key)) || runtimeInjection) {
      delete env[key];
    }
  }
  if (options.managedNodePath) {
    delete env.BUN_BE_BUN;
  }
  if (options.managedGitConfigParameters !== undefined) {
    env.GIT_CONFIG_PARAMETERS = options.managedGitConfigParameters;
  }
  return env;
}

export function withCodexAppServerGitConfig(
  options: CodexAppServerStartOptions,
  parameters: string,
): CodexAppServerStartOptions {
  const env = resolveCodexAppServerSpawnEnv(options);
  const key =
    process.platform === "win32"
      ? Object.keys(env)
          .toSorted()
          .find((name) => name.toUpperCase() === "GIT_CONFIG_PARAMETERS")
      : "GIT_CONFIG_PARAMETERS";
  const inherited = key === undefined ? undefined : env[key];
  return {
    ...options,
    managedGitConfigParameters: appendCodexGitConfigParameters(inherited, parameters),
  };
}

export async function createStdioTransport(
  options: CodexAppServerStartOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
  assertCurrent?: () => void | Promise<void>,
  onSpawn?: (child: CodexStdioChild) => void,
  config?: CodexTimeoutConfig,
): Promise<CodexStdioChild> {
  const isHostedGateway = baseEnv.OPENCLAW_GATEWAY_HOST_LIFELINE?.trim() === "stdin";
  const env = resolveCodexAppServerSpawnEnv(options, baseEnv);
  const invocation = resolveCodexAppServerSpawnInvocation(options, env);
  const nativeCommand =
    options.commandSource === "resolved-managed"
      ? resolveManagedCodexNativeCommand(options.command, { pathExists: () => true })
      : undefined;
  const launchKey = JSON.stringify([
    invocation.command,
    options.cwd ?? process.cwd(),
    nativeCommand ?? null,
    path.isAbsolute(invocation.command) ? null : (env.PATH ?? env.Path),
  ]);
  const previousFailure =
    getCodexAppServerSpawnFailure(launchKey) ??
    (nativeCommand ? getCodexAppServerSpawnFailure(nativeCommand) : undefined);
  if (previousFailure) {
    throw previousFailure;
  }
  const register = await prepareCodexAppServerProcessRegistration(config);
  await assertCurrent?.();
  const reason = options.launchReason ?? "direct";
  embeddedAgentLog.debug("Codex app-server spawn", {
    reason,
    command: invocation.command,
    launcher: options.command,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(nativeCommand ? { nativeCommand } : {}),
    platform: process.platform,
    arch: process.arch,
  });
  let child: CodexStdioChild & Pick<CodexAppServerTransport, "startupFailure">;
  try {
    const spawnOptions = {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env,
    };
    const brokerEligible = process.platform === "linux" && !isHostedGateway;
    const brokerChild = brokerEligible
      ? await trySpawnDetachedBrokerStdio(
          invocation.command,
          invocation.argv,
          spawnOptions,
          assertCurrent,
        )
      : undefined;
    if (brokerEligible && !brokerChild && !reportedMissingBroker) {
      reportedMissingBroker = true;
      embeddedAgentLog.warn("Codex app-server spawn broker unavailable; using the stdio worker.");
    }
    child =
      brokerChild ??
      spawnCodexStdio(
        invocation.command,
        invocation.argv,
        {
          ...spawnOptions,
          detached: process.platform !== "win32" && !isHostedGateway,
          shell: invocation.shell,
          windowsHide: invocation.windowsHide,
        },
        assertCurrent,
      );
  } catch (error) {
    throw recordCodexAppServerSpawnFailure(error, invocation.command, launchKey);
  }
  try {
    const admission = options.boundedTurnAdmission;
    if (admission) {
      child.once("spawn", () => {
        embeddedAgentLog.info(
          `Codex bounded app-server started purpose=${reason} admission=${admission}`,
        );
      });
    }
    if (nativeCommand && invocation.resolution === "node-entrypoint") {
      observeManagedCodexLauncherFailure(child, nativeCommand);
    }
    onSpawn?.(child);
    await register(child);
    await assertCurrent?.();
    return child;
  } catch (error) {
    await closeCodexAppServerTransportAndWait(child, { drainStdio: true, config });
    await assertCurrent?.();
    throw (
      child.startupFailure?.error ??
      recordCodexAppServerSpawnFailure(error, invocation.command, launchKey)
    );
  }
}
