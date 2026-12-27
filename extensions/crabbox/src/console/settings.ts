import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { resolveTimeoutSeconds } from "openclaw/plugin-sdk/number-runtime";
import { executableFileExistsSync } from "openclaw/plugin-sdk/path-existence-runtime";
import { resolveCrabboxBinary } from "../crabbox-binary.js";
import { resolveManagedCrabboxBinaryPath } from "../crabbox-managed-binary.js";
import { normalizeCoordinatorUrl, validateCoordinatorToken } from "./coordinator-auth.js";
import { record } from "./lease.js";
import { identifier, unsafeText } from "./plan.js";

type ConsoleCoordinatorSettings = {
  url: string;
  token: string;
  mode: "managed" | "registered";
};

export type ConsoleSettings = {
  mode: "session" | "observe" | "review" | "guarded";
  access: "write" | "owner";
  transport: "auto" | "coordinator" | "cli";
  coordinator?: ConsoleCoordinatorSettings;
  binary: string;
  workspace: string;
  provider?: string;
  guardedRun?: string;
  passEnv: string[];
  timeoutSeconds: number;
  maxOutputKiB: number;
  maxConcurrent: number;
  requireDoctor: boolean;
};

function resolveConsoleBinary(explicit?: string): string {
  if (explicit) {
    return resolveCrabboxBinary({ explicit, pathEnv: process.env.PATH });
  }
  const managed = resolveManagedCrabboxBinaryPath(process.env);
  if (executableFileExistsSync(managed, process.platform)) {
    return managed;
  }
  return resolveCrabboxBinary({ pathEnv: process.env.PATH });
}

function parseCoordinator(raw: unknown): ConsoleCoordinatorSettings | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!record(raw)) {
    throw new Error("Invalid coordinator settings.");
  }
  const url = normalizeCoordinatorUrl(raw.url);
  const token = validateCoordinatorToken(raw.token);
  const mode = raw.mode ?? "managed";
  if (mode !== "managed" && mode !== "registered") {
    throw new Error("Invalid coordinator mode.");
  }
  return { url, token, mode };
}

export function consoleSettings(
  raw: unknown,
  cfg?: Parameters<typeof resolveTimeoutSeconds>[2],
): ConsoleSettings {
  if (!record(raw)) {
    throw new Error("Expected Crabbox console settings.");
  }
  const {
    mode = "observe",
    access = "owner",
    transport = "auto",
    coordinator,
    provider,
    guardedRun,
    workspace,
    binary,
    passEnv = [],
  } = raw;
  if (mode !== "session" && mode !== "observe" && mode !== "review" && mode !== "guarded") {
    throw new Error("Invalid console mode.");
  }
  if (access !== "write" && access !== "owner") {
    throw new Error("Invalid console access level.");
  }
  if (transport !== "auto" && transport !== "coordinator" && transport !== "cli") {
    throw new Error("Invalid console transport.");
  }
  function path(input: unknown) {
    if (
      typeof input !== "string" ||
      !isAbsolute(input) ||
      unsafeText.test(input) ||
      input.includes("\n")
    ) {
      throw new Error("Use absolute, trusted paths for the Crabbox console.");
    }
    return resolve(input);
  }
  const cwd = workspace === undefined ? homedir() : path(workspace);
  if (
    mode === "session" &&
    (workspace !== undefined ||
      (Array.isArray(passEnv) && passEnv.length) ||
      raw.requireDoctor ||
      coordinator ||
      transport === "coordinator" ||
      guardedRun)
  ) {
    throw new Error(
      "Session mode uses the session CLI environment and working directory. Remove host-only settings.",
    );
  }
  if (
    mode !== "session" &&
    mode !== "observe" &&
    (!workspace || cwd === homedir() || resolve(cwd, "..") === cwd)
  ) {
    throw new Error("Choose a trusted project directory before enabling reviewed operations.");
  }
  if (provider !== undefined && (typeof provider !== "string" || !identifier.test(provider))) {
    throw new Error("Invalid provider name.");
  }
  if (mode === "guarded" && (!guardedRun || !provider)) {
    throw new Error("Guarded mode requires a provider and a launcher.");
  }
  if (
    !Array.isArray(passEnv) ||
    passEnv.length > 64 ||
    !passEnv.every(
      (name: unknown): name is string =>
        typeof name === "string" &&
        /^[A-Z][A-Z0-9_]{0,95}$/u.test(name) &&
        !/^(?:OPENCLAW_|NODE_|LD_|DYLD_|BASH_ENV$|ENV$|PYTHONPATH$|SHELLOPTS$)/u.test(name),
    )
  ) {
    throw new Error("Use approved environment variable names, not values.");
  }
  const limit = (field: string, fallback: number, max: number, min = 1) => {
    const value = raw[field] ?? fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new Error("Invalid " + field + ".");
    }
    return value;
  };
  const explicitTimeout =
    raw.timeoutSeconds == null ? undefined : limit("timeoutSeconds", 900, 86400);
  return {
    mode,
    access,
    transport,
    coordinator: parseCoordinator(coordinator),
    provider,
    workspace: cwd,
    binary:
      mode === "session" && binary === undefined
        ? "crabbox"
        : resolveConsoleBinary(
            binary === undefined || binary === "crabbox" ? undefined : path(binary),
          ),
    guardedRun: guardedRun === undefined ? undefined : path(guardedRun),
    passEnv: [...passEnv],
    get timeoutSeconds() {
      return (
        explicitTimeout ??
        Math.min(86400, resolveTimeoutSeconds("plugin.crabbox.console.command", 900, cfg))
      );
    },
    maxOutputKiB: limit("maxOutputKiB", 512, 4096, 16),
    maxConcurrent: limit("maxConcurrent", 4, 16),
    requireDoctor: raw.requireDoctor === true || mode === "guarded",
  };
}
