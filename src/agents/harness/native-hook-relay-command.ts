import { existsSync } from "node:fs";
import path from "node:path";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  isStandaloneRuntimeExecutable,
  resolveOpenClawCliInvocation,
} from "../../../cli-invocation.mjs";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import { DEFAULT_RELAY_TIMEOUT_MS } from "./native-hook-relay-constants.js";
import type { NativeHookRelayEvent, NativeHookRelayProvider } from "./native-hook-relay-types.js";
import { normalizePositiveInteger, shellQuoteArgs } from "./native-hook-relay-utils.js";

function resolveNativeHookRelayNicePrefix(value: number | false | undefined): string[] {
  if (process.platform === "win32" || value === false || value === undefined) {
    return [];
  }
  const nice = normalizePositiveInteger(value, 0);
  if (nice <= 0) {
    return [];
  }
  return ["nice", "-n", String(nice)];
}

export function resolveNativeHookRelayCommandTimeoutMs(
  configuredTimeoutMs: number | undefined,
  overrideTimeoutMs: number | undefined,
): number | undefined {
  const configured = floorPositiveFiniteNumber(configuredTimeoutMs);
  const override = floorPositiveFiniteNumber(overrideTimeoutMs);
  if (configured === undefined) {
    return override;
  }
  if (override === undefined) {
    return configured;
  }
  return Math.min(configured, override);
}

export function buildNativeHookRelayCommand(
  params: Omit<Parameters<typeof buildNativeHookRelayCommandWithStateDatabase>[0], "stateDbPath">,
): string {
  return buildNativeHookRelayCommandWithStateDatabase(params);
}

export function buildNativeHookRelayCommandWithStateDatabase(params: {
  provider: NativeHookRelayProvider;
  relayId: string;
  stateDbPath?: string;
  remoteCredentialPath?: string;
  generation?: string;
  event: NativeHookRelayEvent;
  preToolUseUnavailable?: "noop";
  timeoutMs?: number;
  registrationTimeoutMs?: number;
  executable?: string;
  nice?: number | false;
  nodeExecutable?: string;
}): string {
  const timeoutMs = normalizePositiveInteger(
    params.timeoutMs,
    resolveTimeoutMs("agents.native-hook-relay", DEFAULT_RELAY_TIMEOUT_MS),
  );
  const target = params.executable
    ? { executable: params.executable, kind: "cli" as const }
    : resolveNativeHookRelayExecutable();
  const executable = target.executable;
  const standaloneExecutable =
    target.kind === "cli" &&
    executable !== "openclaw" &&
    isStandaloneRuntimeExecutable(path.resolve(executable))
      ? path.resolve(executable)
      : undefined;
  const directExecutable =
    standaloneExecutable ?? (executable === "openclaw" ? executable : undefined);
  const invocation =
    target.kind === "cli"
      ? resolveOpenClawCliInvocation({
          execPath: directExecutable ?? params.nodeExecutable ?? process.execPath,
          entryPath: directExecutable ? null : executable,
          execArgv: [],
          args: [],
        })
      : undefined;
  const argv = invocation
    ? [invocation.command, ...invocation.args]
    : [params.nodeExecutable ?? process.execPath, executable];
  const nicePrefix = resolveNativeHookRelayNicePrefix(params.nice);
  const command = shellQuoteArgs([
    ...nicePrefix,
    ...argv,
    "hooks",
    "relay",
    "--provider",
    params.provider,
    "--relay-id",
    params.relayId,
    ...(params.remoteCredentialPath
      ? ["--remote-credential", params.remoteCredentialPath]
      : params.stateDbPath
        ? ["--state-db", params.stateDbPath]
        : []),
    ...(params.generation ? ["--generation", params.generation] : []),
    "--event",
    params.event,
    ...(params.event === "pre_tool_use" && params.preToolUseUnavailable
      ? ["--pre-tool-use-unavailable", params.preToolUseUnavailable]
      : []),
    "--timeout",
    String(timeoutMs),
    ...(!params.remoteCredentialPath && params.registrationTimeoutMs !== undefined
      ? ["--registration-timeout", String(params.registrationTimeoutMs)]
      : []),
  ]);
  return process.platform === "win32" ? command : `exec ${command}`;
}

function resolveNativeHookRelayExecutable(): { executable: string; kind: "worker" | "cli" } {
  const envPath = process.env.OPENCLAW_CLI_PATH?.trim();
  if (envPath && existsSync(envPath)) {
    return { executable: envPath, kind: "cli" };
  }
  if (isStandaloneRuntimeExecutable()) {
    return { executable: process.execPath, kind: "cli" };
  }
  const packageRoot = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (packageRoot) {
    const relayEntry = path.join(packageRoot, "dist", "native-hook-relay", "entry.js");
    if (existsSync(relayEntry)) {
      return { executable: relayEntry, kind: "worker" };
    }
    for (const candidate of [
      path.join(packageRoot, "openclaw.mjs"),
      path.join(packageRoot, "dist", "entry.js"),
      path.join(packageRoot, "scripts", "run-node.mjs"),
    ]) {
      if (existsSync(candidate)) {
        return { executable: candidate, kind: "cli" };
      }
    }
  }
  const argvEntry = process.argv[1];
  if (argvEntry) {
    const resolved = path.resolve(argvEntry);
    if (existsSync(resolved)) {
      return { executable: resolved, kind: "cli" };
    }
  }
  throw new Error("Cannot resolve OpenClaw CLI executable path for native hook relay");
}
