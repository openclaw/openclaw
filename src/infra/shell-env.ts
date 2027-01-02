import { AsyncLocalStorage } from "node:async_hooks";
import {
  type ExecFileSyncOptionsWithBufferEncoding,
  execFileSync,
  spawn,
} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseStrictNonNegativeInteger,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import {
  assertGatewayShellPin,
  checkSynchronousLoginShell,
  GatewayShellError,
  verifyGatewayShellFile,
} from "../agents/workspace-write-scope.js";
import { killProcessTree } from "../process/kill-tree.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { RESTRICTED_SHELL_WRITES, decodeShellWrites } from "../state/restricted-shell-write.js";
import { isTruthyEnvValue } from "./env.js";
import { formatErrorMessage } from "./errors.js";
import { resolveExecutableFromPathEnv } from "./executable-path.js";
import { sanitizeHostExecEnv } from "./host-env-security.js";
import { LruCache } from "./lru-cache.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_SHELL = "/bin/sh";
const LOGIN_SHELL_ENV_COMMAND = "printf '\\0'; env -0";
let lastAppliedKeys: string[] = [];
let cachedShellPath: string | null | undefined;
let cachedEtcShells: Set<string> | null | undefined;
const LOGIN_SHELL_ENV_CACHE_LIMIT = 64;
const loginShellEnvProbeCache = new LruCache<Array<[string, string]>>(LOGIN_SHELL_ENV_CACHE_LIMIT);
const pendingShellPathProbes = new Map<string, Promise<string | null>>();
type LoginShellEnvProbePurpose = "environment-import" | "path";

function resolveShellExecEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const execEnv = sanitizeHostExecEnv({ baseEnv: env });

  const home = os.homedir().trim();
  if (home) {
    execEnv.HOME = home;
  } else {
    delete execEnv.HOME;
  }

  delete execEnv.ZDOTDIR;
  return execEnv;
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  return resolveTimerTimeoutMs(timeoutMs, DEFAULT_TIMEOUT_MS, 0);
}

function readEtcShells(): Set<string> | null {
  if (cachedEtcShells !== undefined) {
    return cachedEtcShells;
  }
  try {
    const raw = fs.readFileSync("/etc/shells", "utf8");
    const entries = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && path.isAbsolute(line));
    cachedEtcShells = new Set(entries);
  } catch {
    cachedEtcShells = null;
  }
  return cachedEtcShells;
}

function isTrustedShellPath(shell: string): boolean {
  if (!path.isAbsolute(shell)) {
    return false;
  }
  const normalized = path.normalize(shell);
  if (normalized !== shell) {
    return false;
  }

  const registeredShells = readEtcShells();
  return registeredShells?.has(shell) === true;
}

function resolveShell(env: NodeJS.ProcessEnv): string {
  const shell = env.SHELL?.trim();
  if (shell && isTrustedShellPath(shell)) {
    return shell;
  }
  return DEFAULT_SHELL;
}

type LoginShellExecParams = {
  shell: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  purpose: LoginShellEnvProbePurpose;
};

function createLoginShellExecSpec(params: LoginShellExecParams) {
  const useInteractiveBash =
    params.purpose === "environment-import" && path.basename(params.shell) === "bash";
  const args = useInteractiveBash
    ? ["-lic", LOGIN_SHELL_ENV_COMMAND]
    : ["-l", "-c", LOGIN_SHELL_ENV_COMMAND];
  const options: ExecFileSyncOptionsWithBufferEncoding & {
    detached: true;
    maxBuffer: number;
    timeout: number;
    stdio: ["ignore", "pipe", "pipe"];
  } = {
    encoding: "buffer",
    timeout: params.timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
    env: params.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  };
  return { shell: params.shell, args, options };
}

function execLoginShellEnvZeroAsync(params: LoginShellExecParams): Promise<Buffer> {
  const { shell, args, options } = createLoginShellExecSpec(params);
  return new Promise((resolve, reject) => {
    let exited = false;
    let outputTimeout: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(shell, args, options);
    const discardOutput = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const stdout: Buffer[] = [];
    let outputBytes = 0;
    let overflow = false;
    const checkBuffer = (bytes: number) => {
      outputBytes += bytes;
      if (!overflow && outputBytes > options.maxBuffer) {
        overflow = true;
        discardOutput();
        child.kill();
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      checkBuffer(chunk.length);
      if (!overflow) {
        stdout.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      checkBuffer(chunk.length);
    });
    child.once("error", (error) => {
      clearTimeout(outputTimeout);
      discardOutput();
      reject(error);
    });
    if (options.timeout > 0) {
      outputTimeout = setTimeout(() => {
        reject(new Error("Login-shell environment check timed out"));
        discardOutput();
        if (!exited && child.pid !== undefined) {
          killProcessTree(child.pid, { detached: true, force: true });
        }
      }, options.timeout);
    }
    child.once("exit", () => {
      exited = true;
      if (child.killed) {
        discardOutput();
      }
    });
    child.once("close", (code, signal) => {
      clearTimeout(outputTimeout);
      if (overflow || child.killed || signal || code !== 0) {
        reject(new Error("Login-shell environment check failed"));
      } else {
        resolve(Buffer.concat(stdout));
      }
    });
  });
}

function parseShellEnv(stdout: Buffer): Map<string, string> {
  const shellEnv = new Map<string, string>();
  const frameEnd = stdout.indexOf(0);
  if (frameEnd < 0) {
    return shellEnv;
  }
  const parts = stdout
    .subarray(frameEnd + 1)
    .toString("utf8")
    .split("\0");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    shellEnv.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return shellEnv;
}

function createLoginShellEnvCacheKey(
  params: Omit<LoginShellExecParams, "env"> & {
    execEnv: NodeJS.ProcessEnv;
  },
): string {
  const startupEnvEntries = Object.entries(params.execEnv)
    .filter(([key]) => {
      if (
        key === "HOME" ||
        key === "PATH" ||
        key === "TERM" ||
        key === "LANG" ||
        key === "LC_ALL" ||
        key === "LC_CTYPE" ||
        key === "USER" ||
        key === "LOGNAME" ||
        key === "TMPDIR"
      ) {
        return true;
      }
      return key.startsWith("XDG_") || key.startsWith("OPENCLAW_");
    })
    .toSorted(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([params.shell, params.timeoutMs, params.purpose, startupEnvEntries]);
}

type LoginShellEnvProbeResult =
  | { ok: true; shellEnv: Map<string, string> }
  | { ok: false; error: string };

function prepareLoginShellEnvProbe(
  params: Parameters<typeof getShellPathFromLoginShell>[0] & { purpose: LoginShellEnvProbePurpose },
) {
  const request: LoginShellExecParams = {
    timeoutMs: resolveTimeoutMs(params.timeoutMs),
    shell: resolveShell(params.env),
    env: resolveShellExecEnv(params.env),
    purpose: params.purpose,
  };
  const cacheKey = createLoginShellEnvCacheKey({
    ...request,
    execEnv: request.env,
  });
  return { request, cacheKey };
}

function loginShellCheck(env: NodeJS.ProcessEnv) {
  return (file: string) =>
    checkSynchronousLoginShell(
      file,
      decodeShellWrites(readConfigMachineState(RESTRICTED_SHELL_WRITES, { env })),
    );
}

function probeLoginShellEnv(
  params: Parameters<typeof getShellPathFromLoginShell>[0] & { purpose: LoginShellEnvProbePurpose },
): LoginShellEnvProbeResult {
  if (process.platform === "win32") {
    return { ok: true, shellEnv: new Map() };
  }

  const { request, cacheKey } = prepareLoginShellEnvProbe(params);
  const cache = params.purpose === "environment-import" ? loginShellEnvProbeCache : undefined;
  const cached = cache?.get(cacheKey);
  if (cached) {
    return { ok: true, shellEnv: new Map(cached) };
  }

  const assertShell = params.assertShell ?? loginShellCheck(params.env);
  if (params.purpose === "path") {
    assertShell(request.shell);
  }
  try {
    if (params.purpose === "environment-import") {
      assertShell(request.shell);
    }
    const spec = createLoginShellExecSpec(request);
    const stdout = execFileSync(spec.shell, spec.args, spec.options);
    const shellEnv = parseShellEnv(stdout);
    cache?.set(cacheKey, [...shellEnv.entries()]);
    return { ok: true, shellEnv };
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
}

type ShellEnvFallbackOptions = Parameters<typeof getShellPathFromLoginShell>[0] & {
  expectedKeys: string[];
  logger?: Pick<typeof console, "warn">;
};

export function loadShellEnvFallback(opts: ShellEnvFallbackOptions): string[] {
  const logger = opts.logger ?? console;

  const missingExpectedKeys = opts.expectedKeys.filter((key) => !Object.hasOwn(opts.env, key));
  if (missingExpectedKeys.length === 0) {
    lastAppliedKeys = [];
    return [];
  }

  const probe = probeLoginShellEnv({
    ...opts,
    purpose: "environment-import",
  });
  if (!probe.ok) {
    logger.warn(`[openclaw] shell env fallback failed: ${probe.error}`);
    lastAppliedKeys = [];
    return [];
  }

  const applied: string[] = [];
  for (const key of missingExpectedKeys) {
    const value = probe.shellEnv.get(key);
    if (!value?.trim()) {
      continue;
    }
    opts.env[key] = value;
    applied.push(key);
  }

  lastAppliedKeys = applied;
  return applied;
}

export function shouldEnableShellEnvFallback(env: NodeJS.ProcessEnv): boolean {
  return isTruthyEnvValue(env.OPENCLAW_LOAD_SHELL_ENV);
}

export function shouldDeferShellEnvFallback(env: NodeJS.ProcessEnv): boolean {
  return isTruthyEnvValue(env.OPENCLAW_DEFER_SHELL_ENV_FALLBACK);
}

export function resolveShellEnvFallbackTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.OPENCLAW_SHELL_ENV_TIMEOUT_MS?.trim();
  if (!raw) {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = parseStrictNonNegativeInteger(raw);
  if (parsed === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  return resolveTimeoutMs(parsed);
}

export async function prepareLoginShellCheck(
  env: NodeJS.ProcessEnv,
  purpose: LoginShellEnvProbePurpose,
) {
  if (process.platform === "win32" || (purpose === "path" && cachedShellPath !== undefined)) {
    return undefined;
  }
  const shell = resolveShell(env);
  try {
    const { stat } = await verifyGatewayShellFile(shell);
    return (file: string) => {
      if (file !== shell) {
        throw new GatewayShellError(
          "The Gateway login shell changed. Check its installation and retry.",
        );
      }
      assertGatewayShellPin(file, stat);
    };
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

const loginPathScope = new AsyncLocalStorage<string | null | ((file: string) => void)>();

export async function withLoginShellPathCheck<T>(
  run: () => Promise<T>,
  prepared?: string | null | GatewayShellError,
) {
  if (prepared instanceof GatewayShellError) {
    return loginPathScope.run(() => {
      throw prepared;
    }, run);
  }
  const scope =
    prepared === undefined ? await prepareLoginShellCheck(process.env, "path") : prepared;
  return scope === undefined ? run() : loginPathScope.run(scope, run);
}

export function getShellPathFromLoginShell(
  opts: {
    assertShell?: (shell: string) => void;
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
  mode: "required" | "optional" = "required",
): string | null {
  const scope = loginPathScope.getStore();
  if (typeof scope === "string" || scope === null) {
    return scope;
  }
  if (cachedShellPath !== undefined) {
    return cachedShellPath;
  }
  if (process.platform === "win32") {
    cachedShellPath = null;
    return cachedShellPath;
  }

  let probe: LoginShellEnvProbeResult;
  try {
    probe = probeLoginShellEnv({
      ...opts,
      purpose: "path",
      assertShell: opts.assertShell ?? scope,
    });
  } catch (error) {
    if (mode === "optional" && error instanceof GatewayShellError) {
      return null;
    }
    throw error;
  }
  if (!probe.ok) {
    return null;
  }

  const shellPath = probe.shellEnv.get("PATH")?.trim();
  cachedShellPath = shellPath || null;
  return cachedShellPath;
}

export function prepareShellPathFromLoginShell(
  opts: Parameters<typeof getShellPathFromLoginShell>[0] & {
    prepareShell?: typeof prepareLoginShellCheck;
  },
): Promise<string | null> {
  if (cachedShellPath !== undefined) {
    return Promise.resolve(cachedShellPath);
  }
  if (process.platform === "win32") {
    cachedShellPath = null;
    return Promise.resolve(null);
  }
  const { request, cacheKey } = prepareLoginShellEnvProbe({ ...opts, purpose: "path" });
  const pending = pendingShellPathProbes.get(cacheKey);
  if (pending) {
    return pending;
  }
  const probe = async () => {
    const assertShell = opts.prepareShell
      ? await opts.prepareShell(opts.env, "path")
      : (opts.assertShell ?? loginShellCheck(opts.env));
    assertShell?.(request.shell);
    try {
      const shellEnv = parseShellEnv(await execLoginShellEnvZeroAsync(request));
      if (cachedShellPath === undefined) {
        cachedShellPath = shellEnv.get("PATH")?.trim() || null;
      }
      return cachedShellPath;
    } catch {
      return cachedShellPath ?? null;
    }
  };
  const result = probe().finally(() => pendingShellPathProbes.delete(cacheKey));
  pendingShellPathProbes.set(cacheKey, result);
  return result;
}

type UserShellExecutableResolution = {
  executable: string;
  pathEnv?: string;
};

export function resolveExecutableFromUserShellPath(
  executable: string,
  opts: Parameters<typeof getShellPathFromLoginShell>[0] & {
    pathEnv?: string;
    includeExtensionless?: boolean;
    strategy: "fallback" | "prefer";
  },
): UserShellExecutableResolution | undefined {
  const direct = resolveExecutableFromPathEnv(
    executable,
    opts.pathEnv ?? opts.env.PATH ?? opts.env.Path ?? "",
    opts.env,
    { includeExtensionless: opts.includeExtensionless },
  );
  if (direct && opts.strategy === "fallback") {
    return { executable: direct };
  }
  const shellPath = getShellPathFromLoginShell(opts, "optional");
  if (!shellPath) {
    return direct ? { executable: direct } : undefined;
  }
  const resolved = resolveExecutableFromPathEnv(executable, shellPath, opts.env, {
    includeExtensionless: opts.includeExtensionless,
  });
  if (resolved) {
    return { executable: resolved, pathEnv: shellPath };
  }
  return direct ? { executable: direct } : undefined;
}

export function isShellEnvAppliedKey(key: string): boolean {
  return lastAppliedKeys.includes(key);
}

export function getShellEnvAppliedKeys(): string[] {
  return [...lastAppliedKeys];
}

export function clearShellEnvAppliedKeys(keys: readonly string[]): void {
  const removed = new Set(keys);
  lastAppliedKeys = lastAppliedKeys.filter((key) => !removed.has(key));
}
