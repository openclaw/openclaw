import path from "node:path";
import { embeddedAgentVitestProjectOwners } from "../../test/vitest/vitest.agents-paths.mjs";
import { parsePermissiveBooleanToken } from "./arg-utils.mts";
import {
  resolveExplicitVitestMode,
  resolveTestProjectsCliBoundary,
  vitestOptionConsumesNextArg,
} from "./vitest-cli-mode.mts";
import { resolveLocalVitestEnv } from "./vitest-local-scheduling.mts";

const VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY = "OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS";

function parsePositiveInt(value: string | undefined): number | null {
  const text = value?.trim();
  if (!text || !/^\d+$/u.test(text)) {
    return null;
  }
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export type VitestEntry = "projects" | "extensions" | "vitest" | "profile";

function cliWorkerBudget(args: string[], mode: VitestEntry): number | null {
  let extensionSeparator = false;
  const { args: parsedArgs, nativeSeparator } =
    mode === "projects" ? resolveTestProjectsCliBoundary(args) : { args, nativeSeparator: -1 };
  let value: string | undefined;
  for (let index = 0; index < parsedArgs.length; index++) {
    const arg = parsedArgs[index]!;
    if (arg === "--") {
      if (
        index === nativeSeparator ||
        mode === "vitest" ||
        mode === "profile" ||
        extensionSeparator
      ) {
        break;
      }
      if (mode === "extensions" && index > 0) {
        extensionSeparator = true;
      }
      continue;
    }
    const workerFlag = /^--(?:maxWorkers|max-workers)(?:=(.*))?$/u.exec(arg);
    if (workerFlag) {
      if (value !== undefined) {
        return null;
      }
      value = workerFlag[1] ?? parsedArgs[++index];
    } else if (vitestOptionConsumesNextArg(arg, parsedArgs[index + 1])) {
      index++;
    }
  }
  return parsePositiveInt(value);
}

// Shards can receive a smaller budget after the CLI has loaded the compiler.
const cliDefaults = new Map<string, string>();

export async function withVitestNativeWorkers(
  args: string[],
  mode: VitestEntry,
  run: () => Promise<void>,
) {
  // A focused run can forward options after "--" to the project router.
  const delegated =
    mode === "vitest" && args.includes("--")
      ? (await import("../run-vitest.mts")).resolveTestProjectsDelegationArgs(args)
      : null;
  const settings = resolveVitestNativeWorkerEnv(
    process.env,
    delegated ?? args,
    delegated ? "projects" : mode,
  );
  const previous = new Map<string, string | undefined>();
  try {
    for (const [key, value] of Object.entries(settings)) {
      if (value && !process.env[key]?.trim()) {
        previous.set(key, process.env[key]);
        cliDefaults.set(key, value);
        process.env[key] = value;
      }
    }
    await run();
  } finally {
    for (const [key, value] of previous) {
      cliDefaults.delete(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

export function resolveVitestNativeWorkerEnv(
  env: NodeJS.ProcessEnv,
  args: string[] = [],
  mode: VitestEntry = "vitest",
): NodeJS.ProcessEnv {
  if (!cliDefaults.size && env.RAYON_NUM_THREADS?.trim() && env.TOKIO_WORKER_THREADS?.trim()) {
    return {};
  }
  const configured =
    parsePositiveInt(env.OPENCLAW_VITEST_MAX_WORKERS ?? env.OPENCLAW_TEST_WORKERS) ??
    (env.OPENCLAW_TEST_PROJECTS_SERIAL === "1" ? 1 : null);
  const requested = cliWorkerBudget(args, mode);
  if (requested === null && configured === null) {
    return {};
  }
  const count = Math.min(requested ?? 4, configured ?? 4, 4);
  const limit = (key: string) => {
    const current = env[key]?.trim();
    if (current && current !== cliDefaults.get(key)) {
      return current;
    }
    return String(Math.min(count, Number(current || count)));
  };
  return {
    RAYON_NUM_THREADS: limit("RAYON_NUM_THREADS"),
    TOKIO_WORKER_THREADS: limit("TOKIO_WORKER_THREADS"),
  };
}

export function resolveVitestProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...resolveLocalVitestEnv(env),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...resolveVitestNativeWorkerEnv(env),
  };
}

export function resolveSharedVitestCompilerEnv(
  environments: NodeJS.ProcessEnv[],
): NodeJS.ProcessEnv {
  const resolved = environments.map((env) => resolveVitestProcessEnv(env));
  const shared = { ...resolved[0] };
  const testOnlyKeys = new Set([
    "OPENCLAW_TEST_PROJECTS_PARALLEL",
    "OPENCLAW_VITEST_MAX_WORKERS",
    "OPENCLAW_TEST_WORKERS",
    "OPENCLAW_VITEST_SHARD_NAME",
    "OPENCLAW_NODE_TEST_VITEST_ARGS_JSON",
    "OPENCLAW_VITEST_NO_OUTPUT_HEARTBEAT_MS",
  ]);
  for (const key of new Set(resolved.flatMap((env) => Object.keys(env)))) {
    const values = resolved.map((env) => env[key]);
    if (values.every((value) => value === shared[key])) {
      continue;
    }
    if (key === VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY) {
      const deadlines = values.map(parsePositiveInt).filter((value) => value !== null);
      if (deadlines.length > 0) {
        shared[key] = String(Math.min(...deadlines));
      } else {
        delete shared[key];
      }
      continue;
    }
    if (testOnlyKeys.has(key)) {
      delete shared[key];
      continue;
    }
    if (key === "RAYON_NUM_THREADS" || key === "TOKIO_WORKER_THREADS") {
      const limits = values.filter((value) => value?.trim()).map(parsePositiveInt);
      if (limits.every((limit) => limit !== null)) {
        if (limits.length > 0) {
          shared[key] = String(Math.min(...limits));
        } else {
          delete shared[key];
        }
        continue;
      }
    }
    throw new Error(`CI groups cannot share a compiler with differing ${key}`);
  }
  return shared;
}

const DEFAULT_VITEST_NO_OUTPUT_TIMEOUT_MS = 120_000;
export const DEFAULT_VITEST_NO_OUTPUT_HEARTBEAT_MS = 30_000;
export const DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS = 300_000;
const DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS = 2_400_000;
const VITEST_NO_OUTPUT_HEARTBEAT_ENV_KEY = "OPENCLAW_VITEST_NO_OUTPUT_HEARTBEAT_MS";
const GATEWAY_VITEST_CONFIG = "test/vitest/vitest.gateway.config.ts";
const VITEST_CONFIG_NO_OUTPUT_TIMEOUT_MS = new Map([
  ["test/vitest/vitest.e2e.config.ts", DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  [
    "test/vitest/vitest.package-contract.config.ts",
    DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  ["test/vitest/vitest.tui-pty.config.ts", DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  [GATEWAY_VITEST_CONFIG, DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  ["test/vitest/vitest.ui-e2e.config.ts", DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  [
    "test/vitest/vitest.ui-e2e-prebuilt.config.ts",
    DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  ["test/vitest/vitest.full-agentic.config.ts", DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  [
    "test/vitest/vitest.full-core-contracts.config.ts",
    DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.full-core-tooling.config.ts",
    DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.contracts-plugin.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  ["test/vitest/vitest.infra.config.ts", DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS],
  [
    "test/vitest/vitest.extension-discord.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.extension-codex.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.gateway-core.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.gateway-server.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
  [
    "test/vitest/vitest.gateway-database-workers.config.ts",
    DEFAULT_EXTRA_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  ],
]);
for (const owner of embeddedAgentVitestProjectOwners) {
  VITEST_CONFIG_NO_OUTPUT_TIMEOUT_MS.set(
    owner.config,
    DEFAULT_LONG_RUNNING_VITEST_NO_OUTPUT_TIMEOUT_MS,
  );
}
export function resolveVitestNoOutputTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  return parsePositiveInt(env[VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY]);
}

export function resolveVitestNoOutputHeartbeatMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  return parsePositiveInt(env[VITEST_NO_OUTPUT_HEARTBEAT_ENV_KEY]);
}

export function resolveRunVitestSpawnEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = [],
): NodeJS.ProcessEnv {
  const explicitMode = resolveExplicitVitestMode(argv);
  if (explicitMode === "watch") {
    return env;
  }
  if (explicitMode !== "run" && parsePermissiveBooleanToken(env.CI) !== true) {
    return env;
  }
  const defaultTimeoutMs = resolveDefaultVitestNoOutputTimeoutMs(argv);
  const hasTimeout = Object.hasOwn(env, VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY);
  const envTimeoutMs = hasTimeout ? parsePositiveInt(env[VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY]) : null;
  const configArg = resolveVitestConfigArg(argv);
  const configFloorMs = configArg === null ? null : resolveVitestConfigNoOutputTimeoutMs(configArg);
  const timeoutMs = hasTimeout
    ? envTimeoutMs === null || configFloorMs === null
      ? envTimeoutMs
      : Math.max(envTimeoutMs, configFloorMs)
    : defaultTimeoutMs;
  const hasHeartbeat = Object.hasOwn(env, VITEST_NO_OUTPUT_HEARTBEAT_ENV_KEY);
  return {
    ...env,
    ...(timeoutMs !== null && timeoutMs !== envTimeoutMs
      ? { [VITEST_NO_OUTPUT_TIMEOUT_ENV_KEY]: String(timeoutMs) }
      : {}),
    ...(!hasHeartbeat && timeoutMs !== null && DEFAULT_VITEST_NO_OUTPUT_HEARTBEAT_MS < timeoutMs
      ? { [VITEST_NO_OUTPUT_HEARTBEAT_ENV_KEY]: String(DEFAULT_VITEST_NO_OUTPUT_HEARTBEAT_MS) }
      : {}),
  };
}

export function resolveDefaultVitestNoOutputTimeoutMs(argv: string[] = []): number {
  const config = resolveVitestConfigArg(argv);
  return config === null
    ? DEFAULT_VITEST_NO_OUTPUT_TIMEOUT_MS
    : (resolveVitestConfigNoOutputTimeoutMs(config) ?? DEFAULT_VITEST_NO_OUTPUT_TIMEOUT_MS);
}

export function resolveVitestConfigArg(argv: string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      break;
    }
    if (arg === "--") {
      return null;
    }
    for (const option of ["--config", "-c"]) {
      if (arg === option || arg === `${option}=`) {
        return argv[index + 1] ?? null;
      }
      if (arg.startsWith(`${option}=`)) {
        return arg.slice(option.length + 1);
      }
    }
  }
  return null;
}

function resolveVitestConfigNoOutputTimeoutMs(config: string): number | null {
  const normalized = normalizeVitestConfigPath(config);
  for (const [candidate, timeoutMs] of VITEST_CONFIG_NO_OUTPUT_TIMEOUT_MS) {
    if (matchesVitestConfigPath(normalized, candidate)) {
      return timeoutMs;
    }
  }
  return null;
}

export function normalizeVitestConfigPath(config: string): string {
  return path.normalize(config).replaceAll(path.sep, "/").replace(/^\.\//u, "");
}

export function matchesVitestConfigPath(normalized: string, candidate: string): boolean {
  return normalized === candidate || normalized.endsWith("/" + candidate);
}
