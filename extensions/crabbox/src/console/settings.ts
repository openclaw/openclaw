import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { resolveCrabboxBinary } from "../crabbox-binary.js";
import { record } from "./lease.js";
import { unsafeText } from "./plan.js";

export type ConsoleSettings = {
  mode: "observe" | "review" | "guarded";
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
export function consoleSettings(raw: unknown): ConsoleSettings {
  if (!record(raw)) {
    throw new Error("Expected Crabbox console settings.");
  }
  const { mode = "observe", provider, guardedRun, workspace, binary, passEnv = [] } = raw;
  if (mode !== "observe" && mode !== "review" && mode !== "guarded") {
    throw new Error("Invalid console mode.");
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
  if (mode !== "observe" && (!workspace || cwd === homedir() || resolve(cwd, "..") === cwd)) {
    throw new Error("Choose a trusted project directory before enabling reviewed operations.");
  }
  if (
    provider !== undefined &&
    (typeof provider !== "string" || !/^[a-z0-9][a-z0-9_.+-]{0,159}$/iu.test(provider))
  ) {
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
  return {
    mode,
    provider,
    workspace: cwd,
    binary: resolveCrabboxBinary({
      explicit: binary === undefined || binary === "crabbox" ? undefined : path(binary),
      pathEnv: process.env.PATH,
    }),
    guardedRun: guardedRun === undefined ? undefined : path(guardedRun),
    passEnv: [...passEnv],
    timeoutSeconds: limit("timeoutSeconds", 900, 86400),
    maxOutputKiB: limit("maxOutputKiB", 512, 4096, 16),
    maxConcurrent: limit("maxConcurrent", 4, 16),
    requireDoctor: raw.requireDoctor === true || mode === "guarded",
  };
}
