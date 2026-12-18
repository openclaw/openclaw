import fs from "node:fs";
import { readChildRuntimeViability } from "../infra/child-runtime-viability.js";
import {
  isWrapped,
  OOM_SCORE_RESTORE_EXEC_ENV_SCRIPT,
  OOM_SCORE_WRAP_SCRIPT,
  OOM_SCORE_WRAP_SHELL,
  raiseChildOomScore,
  shouldAdjustChildOomScore,
  type OomWrapOptions,
} from "./linux-oom-score-spawn.js";

export { spawnOomScoreAdjusted, type OomWrapOptions } from "./linux-oom-score-spawn.js";

const SHELL_INIT_ENV_CARRIERS = [
  ["BASH_ENV", "OC_INTERNAL_OOM_EXEC_BASH_ENV"],
  ["ENV", "OC_INTERNAL_OOM_EXEC_ENV"],
  ["CDPATH", "OC_INTERNAL_OOM_EXEC_CDPATH"],
  ["PS4", "OC_INTERNAL_OOM_EXEC_PS4"],
] as const;
const NON_RESTORABLE_BASH_ENV_KEY = /^(?:SHELLOPTS|BASHOPTS|BASH_FUNC_.*)$/u;

let cachedShellAvailable: boolean | null = null;
function defaultShellAvailable(): boolean {
  if (cachedShellAvailable !== null) {
    return cachedShellAvailable;
  }
  try {
    cachedShellAvailable = fs.statSync(OOM_SCORE_WRAP_SHELL).isFile();
  } catch {
    cachedShellAvailable = false;
  }
  return cachedShellAvailable;
}

export type OomScoreAdjustedSpawn = {
  command: string;
  args: string[];
  argv0?: string;
  env: NodeJS.ProcessEnv | undefined;
  wrapped: boolean;
  afterSpawn?: (pid: number | undefined) => void;
};

function hardenShellEnv(baseEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  for (const [key] of SHELL_INIT_ENV_CARRIERS) {
    delete next[key];
  }
  for (const key of Object.keys(next)) {
    if (NON_RESTORABLE_BASH_ENV_KEY.test(key)) {
      delete next[key];
    }
  }
  return next;
}

function prepareOomScoreAdjustedSpawnWithExecEnvPolicy(
  command: string,
  args: readonly string[] = [],
  options?: OomWrapOptions,
  preserveExecEnv = false,
): OomScoreAdjustedSpawn {
  const copy = [...args];
  const directSpawn: OomScoreAdjustedSpawn = {
    command,
    args: copy,
    ...(options?.argv0 === undefined ? {} : { argv0: options.argv0 }),
    env: options?.env,
    wrapped: false,
  };
  if (
    !command ||
    command.startsWith("-") ||
    !shouldAdjustChildOomScore(options) ||
    (command === process.execPath && !readChildRuntimeViability().available)
  ) {
    return directSpawn;
  }
  if (options?.argv0 !== undefined && options.argv0 !== command) {
    return { ...directSpawn, afterSpawn: raiseChildOomScore };
  }
  if (!(options?.shellAvailable ?? defaultShellAvailable)()) {
    return directSpawn;
  }
  if (!preserveExecEnv && isWrapped(command, copy)) {
    return { command, args: copy, env: hardenShellEnv(options?.env), wrapped: true };
  }
  const effectiveEnv = options?.env ?? process.env;
  if (
    preserveExecEnv &&
    Object.entries(effectiveEnv).some(
      ([key, value]) => value !== undefined && NON_RESTORABLE_BASH_ENV_KEY.test(key),
    )
  ) {
    return directSpawn;
  }
  const wrappedEnv = hardenShellEnv(effectiveEnv);
  if (preserveExecEnv) {
    for (const [key, carrier] of SHELL_INIT_ENV_CARRIERS) {
      if (effectiveEnv[carrier] !== undefined) {
        return directSpawn;
      }
      delete wrappedEnv[carrier];
      if (effectiveEnv[key] !== undefined) {
        wrappedEnv[carrier] = effectiveEnv[key];
      }
    }
  }
  const wrapScript = preserveExecEnv ? OOM_SCORE_RESTORE_EXEC_ENV_SCRIPT : OOM_SCORE_WRAP_SCRIPT;
  return {
    command: OOM_SCORE_WRAP_SHELL,
    args: ["-c", wrapScript, command, ...copy],
    env: wrappedEnv,
    wrapped: true,
  };
}

export function prepareOomScoreAdjustedSpawn(
  command: string,
  args: readonly string[] = [],
  options?: OomWrapOptions,
): OomScoreAdjustedSpawn {
  return prepareOomScoreAdjustedSpawnWithExecEnvPolicy(command, args, options);
}

export function prepareOomScoreAdjustedSpawnPreservingExecEnv(
  command: string,
  args: readonly string[] = [],
  options?: OomWrapOptions,
): OomScoreAdjustedSpawn {
  return prepareOomScoreAdjustedSpawnWithExecEnvPolicy(command, args, options, true);
}
