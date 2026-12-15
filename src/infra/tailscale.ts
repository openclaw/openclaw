import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createAsyncLock } from "@openclaw/fs-safe/advanced";
import {
  asDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
} from "@openclaw/normalization-core/number-coercion";
import { asNullableObjectRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { runExec } from "../process/exec.js";
import { signalProcessTree } from "../process/kill-tree.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { extractTailscaleServeGatewayUrls } from "../shared/tailscale-status.js";
import { assertChildRuntimeAvailable, observeChildRuntime } from "./child-runtime-viability.js";
import { isVitestRuntimeEnv } from "./env.js";
import { toErrorObject } from "./errors.js";
import { resolveExecutableFromPathEnv } from "./executable-path.js";
import { retryAsync } from "./retry.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerEnv, resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import {
  isTransientTailscaleStatusError,
  parsePossiblyNoisyJsonObject,
  waitForTailscaleBackendReady,
} from "./tailscale-backend-ready.js";
import {
  TAILSCALE_ROUTE_OWNER_ARG,
  type TailscaleRouteOwnerMessage,
} from "./tailscale-route-owner-protocol.js";
import { TailscaleRouteOwnershipConflictError } from "./tailscale-route-ownership-error.js";
import { TailscaleServeDisabledError } from "./tailscale-serve-disabled-error.js";

const TAILSCALE_STATUS_ATTEMPTS = 3;
const TAILSCALE_STATUS_RETRY_DELAY_MS = 500;
const TAILSCALE_ROUTE_START_TIMEOUT_MS = 15_000;
// Join sudo signal helpers (up to 5s each) and the worker's 2s escalation grace.
const TAILSCALE_ROUTE_STOP_TIMEOUT_MS = 15_000;
// Sudo versions phrase `-n` credential failures differently. Require its prefix
// so an authorized Tailscale retry keeps ownership of every operational error.
const SUDO_NONINTERACTIVE_AUTH_ERROR =
  /^sudo: (?:a password is required|no password was provided|a terminal is required|no tty present|no askpass program specified)/im;

function tailnetHostnameFromStatus(parsed: Record<string, unknown>): string {
  const self = readRecord(parsed.Self);
  const dns = typeof self?.DNSName === "string" ? self.DNSName : undefined;
  const ips = Array.isArray(self?.TailscaleIPs)
    ? ((parsed.Self as { TailscaleIPs?: string[] }).TailscaleIPs ?? [])
    : [];
  if (dns && dns.length > 0) {
    return dns.replace(/\.$/, "");
  }
  const [firstIp] = ips;
  if (firstIp !== undefined) {
    return firstIp;
  }
  throw new Error("Could not determine Tailscale DNS or IP");
}

export async function findTailscaleBinary(platform = process.platform): Promise<string | null> {
  const checkBinary = async (filePath: string): Promise<boolean> => {
    if (!filePath || !existsSync(filePath)) {
      return false;
    }
    try {
      await runExec(filePath, ["version"], { timeoutMs: 3000 });
      return true;
    } catch {
      return false;
    }
  };

  try {
    const fromPath = resolveExecutableFromPathEnv(
      "tailscale",
      process.env.PATH ?? "",
      process.env,
      {
        cwd: process.cwd(),
        useCache: false,
      },
    );
    if (fromPath && (await checkBinary(fromPath))) {
      return fromPath;
    }
  } catch {}

  const macAppPath = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  if (await checkBinary(macAppPath)) {
    return macAppPath;
  }

  if (platform !== "darwin") {
    return null;
  }
  try {
    const { stdout } = await runExec("locate", ["Tailscale.app"]);
    const candidates = stdout
      .trim()
      .split("\n")
      .filter((line) => line.includes("/Tailscale.app/Contents/MacOS/Tailscale"));
    for (const candidate of candidates) {
      if (await checkBinary(candidate)) {
        return candidate;
      }
    }
  } catch {}

  return null;
}

export async function getTailnetHostname(exec: typeof runExec = runExec, detectedBinary?: string) {
  const candidates = detectedBinary
    ? [detectedBinary]
    : ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  let lastError: unknown;

  for (const candidate of candidates) {
    if (candidate.startsWith("/") && !existsSync(candidate)) {
      continue;
    }
    try {
      const { stdout } = await exec(candidate, ["status", "--json"], {
        timeoutMs: 5000,
        maxBuffer: 16 * 1024 * 1024,
      });
      return tailnetHostnameFromStatus(stdout ? parsePossiblyNoisyJsonObject(stdout) : {});
    } catch (err) {
      lastError = err;
    }
  }

  throw toErrorObject(
    lastError ?? new Error("Could not determine Tailscale DNS or IP"),
    "Non-Error thrown",
  );
}

let cachedTailscaleBinary: string | null = null;

async function getTailscaleBinary(): Promise<string> {
  const forcedBinary = isVitestRuntimeEnv()
    ? process.env.OPENCLAW_TEST_TAILSCALE_BINARY?.trim()
    : undefined;
  if (forcedBinary) {
    cachedTailscaleBinary = forcedBinary;
    return forcedBinary;
  }
  if (cachedTailscaleBinary) {
    return cachedTailscaleBinary;
  }
  cachedTailscaleBinary = await findTailscaleBinary();
  return cachedTailscaleBinary ?? "tailscale";
}

export type TailscaleRouteClaim = {
  exited: Promise<string>;
  isActive: () => boolean;
  stop: () => Promise<void>;
};

// Foreground startups replace the daemon's shared Serve config using an ETag.
// Serialize our starts and owned stops, not the lifetime of each claim.
const serializeTailscaleRouteOperation = createAsyncLock();

type TailscaleRouteOwnerFailure = Pick<
  Extract<TailscaleRouteOwnerMessage, { type: "failed" }>,
  "code" | "stdout" | "stderr"
>;

function routeClaimError(
  message: TailscaleRouteOwnerFailure,
  serveStatus: string,
  mode: "serve" | "funnel",
  startupDeadlineExpired: boolean,
): Error {
  const output = `${message.stderr}\n${message.stdout}`;
  if (
    mode === "serve" &&
    (message.code !== null || startupDeadlineExpired) &&
    // Serve can exit zero or wait for policy enablement until our deadline stops it.
    // Inspect its final output after retirement; additional diagnostics stay fatal.
    /^\s*Serve is not enabled on your tailnet\.(?:\s+(?:To enable, visit:\s+)?https:\/\/\S+)?\s*$/u.test(
      output,
    )
  ) {
    return new TailscaleServeDisabledError();
  }
  const conflict = /listener already exists for port (\d+)/i.exec(output);
  if (conflict) {
    return new TailscaleRouteOwnershipConflictError(Number(conflict[1]), serveStatus);
  }
  const detail = [message.stderr.trim(), message.stdout.trim()].find(Boolean);
  return Object.assign(new Error(detail || "Tailscale route owner exited before claiming route"), {
    code: message.code,
    stdout: message.stdout,
    stderr: message.stderr,
  });
}

async function startTailscaleRouteOwner(
  mode: "serve" | "funnel",
  argv: string[],
  serveStatus: string,
  signal?: AbortSignal,
): Promise<TailscaleRouteClaim> {
  signal?.throwIfAborted();
  const workerUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.tailscaleRouteOwner);
  const execArgv = workerUrl.pathname.endsWith(".ts") ? ["--import", "tsx"] : undefined;
  assertChildRuntimeAvailable();
  const worker = fork(
    fileURLToPath(workerUrl),
    [TAILSCALE_ROUTE_OWNER_ARG, JSON.stringify({ argv })],
    {
      env: resolveRuntimeWorkerEnv(workerUrl, process.env),
      execArgv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  const runtimeFailure = observeChildRuntime(worker);
  let routePid: number | undefined;
  let ready = false;
  let active = false;
  let stopping = false;
  let failure: Error | undefined;
  let stopFailure: Error | undefined;
  let cliCode: number | null | undefined;
  let diagnosis: Promise<void> | undefined;
  const { promise: exited, resolve: resolveExit } = createDeferredCore<string>();

  let startupDeadlineExpired = false;
  const startup = raceWithTimeout(
    () =>
      new Promise<void>((resolve, reject) => {
        worker.on("message", (message: unknown) => {
          const event = readRecord(message);
          if (!event) {
            return;
          }
          if (event.type === "spawned") {
            if (typeof event.pid !== "number") {
              return;
            }
            routePid = event.pid;
          } else if (event.type === "ready") {
            ready = true;
            active = true;
            resolve();
          } else if (event.type === "stop-failed" && typeof event.message === "string") {
            stopFailure = new Error(event.message);
          } else if (event.type === "failed") {
            if (
              (event.code !== null && typeof event.code !== "number") ||
              typeof event.stdout !== "string" ||
              typeof event.stderr !== "string"
            ) {
              return;
            }
            cliCode = event.code;
            failure = routeClaimError(
              {
                code: event.code,
                stdout: event.stdout,
                stderr: event.stderr,
              },
              serveStatus,
              mode,
              startupDeadlineExpired,
            );
            if (!ready) {
              reject(failure);
            }
          }
        });
        worker.once("error", (error) => {
          failure = toErrorObject(error, "Tailscale route owner failed");
          // Failed exec has no process to stop; close publishes its runtime diagnosis.
          if (worker.pid !== undefined) {
            reject(failure);
          }
        });
        worker.once("close", (code, exitSignal) => {
          active = false;
          const reason = exitSignal ? `signal ${exitSignal}` : `code ${code ?? "unknown"}`;
          diagnosis = runtimeFailure()
            .catch((error: unknown) =>
              failure
                ? new AggregateError([failure, error], "Tailscale runtime diagnosis failed", {
                    cause: failure,
                  })
                : toErrorObject(error, "Tailscale runtime diagnosis failed"),
            )
            .then((runtimeError) => {
              failure = runtimeError ?? failure;
              if (!ready) {
                reject(
                  failure ?? new Error(`Tailscale route owner exited before readiness (${reason})`),
                );
              }
            });
          // Physical completion ends cleanup escalation even while diagnosis waits on I/O.
          resolveExit(
            `worker ${reason}${cliCode !== undefined ? `; CLI code ${cliCode ?? "unknown"}` : ""}`,
          );
        });
      }),
    TAILSCALE_ROUTE_START_TIMEOUT_MS,
    () => {
      startupDeadlineExpired = true;
      throw new Error("Tailscale route claim did not become ready within 15 seconds");
    },
    { ref: false, signal, onAbort: (aborted) => aborted.throwIfAborted() },
  );

  const stop = async () => {
    if (stopping) {
      await exited;
      return;
    }
    stopping = true;
    if (worker.connected) {
      try {
        worker.send({ type: "stop" }, () => undefined);
      } catch {
        worker.kill("SIGTERM");
      }
    } else {
      worker.kill("SIGTERM");
    }
    if (await settlesWithin(exited, TAILSCALE_ROUTE_STOP_TIMEOUT_MS)) {
      if (stopFailure) {
        throw stopFailure;
      }
      return;
    }
    if (routePid) {
      signalProcessTree(routePid, "SIGKILL", { detached: process.platform !== "win32" });
    }
    worker.kill("SIGKILL");
    await exited;
    throw stopFailure ?? new Error("Tailscale route cleanup did not finish");
  };

  try {
    await startup;
    signal?.throwIfAborted();
    return { exited, isActive: () => active, stop };
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      throw new AggregateError(
        [failure ?? error, cleanupError],
        "Tailscale route startup and cleanup failed",
        { cause: cleanupError },
      );
    }
    await diagnosis;
    signal?.throwIfAborted();
    throw failure ?? error;
  }
}

/** Claim the Gateway route, adopting only its recognized legacy root handler. */
export async function claimTailscaleRoute(
  mode: "serve" | "funnel",
  target: number,
  gatewayPort: number,
  info: (message: string) => void,
  signal?: AbortSignal,
): Promise<TailscaleRouteClaim> {
  return serializeTailscaleRouteOperation(() =>
    claimTailscaleRouteOwned({ mode, target, gatewayPort, info, signal }),
  );
}

/** Claim a private HTTPS Serve port without adopting or clearing existing routes. */
export async function claimTailscaleServePort(
  target: number,
  httpsPort: number,
  assertCurrent: () => void,
): Promise<TailscaleRouteClaim> {
  for (const [name, port] of [
    ["target", target],
    ["httpsPort", httpsPort],
  ] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RangeError(`Tailscale ${name} must be an integer port between 1 and 65535`);
    }
  }
  return serializeTailscaleRouteOperation(() =>
    claimTailscaleRouteOwned({
      mode: "serve",
      target,
      httpsPort,
      assertCurrent,
      info: () => undefined,
    }),
  );
}

// Startup failure cleanup stays inside the queued operation. Only a returned
// claim's stop reenters the queue, so cleanup cannot deadlock its own startup.
async function claimTailscaleRouteOwned(
  params: {
    target: number;
    info: (message: string) => void;
    assertCurrent?: () => void;
    signal?: AbortSignal;
  } & (
    | { mode: "serve" | "funnel"; gatewayPort: number; httpsPort?: never }
    | { mode: "serve"; httpsPort: number; gatewayPort?: never }
  ),
): Promise<TailscaleRouteClaim> {
  const { mode, target, info } = params;
  let authorityDenied = false;
  const assertCurrent = () => {
    try {
      params.signal?.throwIfAborted();
      params.assertCurrent?.();
    } catch (error) {
      // An owner denial must never be retried as a local CLI permission failure.
      authorityDenied = true;
      throw error;
    }
  };
  assertCurrent();
  const tailscaleBin = await getTailscaleBinary();
  let adopted = false;
  const start = async (bin: string, prefix: string[] = []) => {
    assertCurrent();
    const exec = (args: string[]) =>
      runExec(bin, [...prefix, ...args], {
        timeoutMs: 5000,
        maxBuffer: 400_000,
        signal: params.signal,
      }).finally(() => params.signal?.throwIfAborted());
    await waitForTailscaleBackendReady({
      bin,
      prefix,
      info,
      signal: params.signal,
      managedMode: mode,
    });
    assertCurrent();
    const { stdout } = await exec(["serve", "status", "--json"]);
    const routes =
      params.gatewayPort === undefined
        ? undefined
        : extractTailscaleServeGatewayUrls(stdout, params.gatewayPort, true);
    // Foreground claims require a free port. Never clear sibling handlers or
    // infer ownership from the new ephemeral backend instead of the Gateway port.
    if (routes?.some((url) => !new URL(url).port)) {
      assertCurrent();
      await exec(["serve", "--yes", "--https=443", "--set-path=/", "off"]);
      adopted = true;
    }
    assertCurrent();
    return startTailscaleRouteOwner(
      mode,
      [
        bin,
        ...prefix,
        mode,
        "--yes",
        "--bg=false",
        ...(params.httpsPort === undefined ? [] : [`--https=${params.httpsPort}`]),
        `${target}`,
      ],
      stdout,
      params.signal,
    );
  };
  let claim: TailscaleRouteClaim;
  try {
    claim = await start(tailscaleBin);
  } catch (error) {
    if (authorityDenied || params.signal?.aborted) {
      throw error;
    }
    const hint = tailscalePermissionHint(error);
    if (!hint) {
      throw error;
    }
    try {
      claim = await start("sudo", ["-n", tailscaleBin]);
    } catch (sudoError) {
      if (authorityDenied) {
        throw sudoError;
      }
      const { stderr, message } = extractExecErrorText(sudoError);
      const detail = stderr.trim() || message.trim();
      if (!SUDO_NONINTERACTIVE_AUTH_ERROR.test(detail)) {
        throw sudoError;
      }
      throw new Error(
        `Tailscale ${mode} needs elevated access and non-interactive sudo failed: ${detail}. ${hint}`,
        { cause: sudoError },
      );
    }
  }
  if (adopted) {
    info("Tailscale route adopted from a previous OpenClaw release");
  }
  return {
    ...claim,
    stop: () => serializeTailscaleRouteOperation(claim.stop),
  };
}

/** Resolve the hostname after Serve startup, while the local daemon may still be settling. */
export async function getTailnetHostnameAfterServe(
  exec: typeof runExec = runExec,
): Promise<string> {
  const candidate = await getTailscaleBinary();
  const parsed = await retryAsync(
    async () => {
      const { stdout } = await exec(candidate, ["status", "--json"], {
        timeoutMs: 5000,
        maxBuffer: 16 * 1024 * 1024,
        // Hostname discovery is best-effort. Avoid scary command-failure logs while the
        // local daemon settles after Serve configuration.
        logOutput: false,
      });
      return stdout ? parsePossiblyNoisyJsonObject(stdout) : {};
    },
    {
      attempts: TAILSCALE_STATUS_ATTEMPTS,
      minDelayMs: TAILSCALE_STATUS_RETRY_DELAY_MS,
      maxDelayMs: TAILSCALE_STATUS_RETRY_DELAY_MS,
      jitter: 0,
      shouldRetry: isTransientTailscaleStatusError,
    },
  );
  return tailnetHostnameFromStatus(parsed);
}

type ExecErrorDetails = {
  stdout?: unknown;
  stderr?: unknown;
  message?: unknown;
  code?: unknown;
};

export type TailscaleWhoisIdentity = {
  login: string;
  name?: string;
};

type TailscaleWhoisCacheEntry = {
  value: TailscaleWhoisIdentity | null;
  expiresAt: number;
};

const whoisCache = new Map<string, TailscaleWhoisCacheEntry>();

function extractExecErrorText(err: unknown) {
  const errOutput = err as ExecErrorDetails;
  const stdout = typeof errOutput.stdout === "string" ? errOutput.stdout : "";
  const stderr = typeof errOutput.stderr === "string" ? errOutput.stderr : "";
  const message = typeof errOutput.message === "string" ? errOutput.message : "";
  const code = typeof errOutput.code === "string" ? errOutput.code : "";
  return { stdout, stderr, message, code };
}

function tailscalePermissionHint(err: unknown): string | undefined {
  const { stdout, stderr, message, code } = extractExecErrorText(err);
  if (
    (stderr.trim() || stdout.trim() || message.trim()).endsWith(
      "must be root, or be an operator and able to run 'sudo tailscale' to serve a path or Unix socket",
    )
  ) {
    return "Check `tailscale serve status --json` for path or Unix socket handlers. Tailscale checks all handlers, even for an operator.";
  }
  const combined = normalizeLowercaseStringOrEmpty(`${stdout}\n${stderr}\n${message}`);
  if (
    code.toUpperCase() === "EACCES" ||
    combined.includes("permission denied") ||
    combined.includes("access denied") ||
    combined.includes("not permitted") ||
    combined.includes("requires root") ||
    combined.includes("must be run as root") ||
    combined.includes("must be run with sudo") ||
    combined.includes("requires sudo") ||
    combined.includes("need sudo")
  ) {
    return "Run `sudo tailscale set --operator=$USER` once so the unprivileged path succeeds.";
  }
  return undefined;
}

export async function hasTailscaleFunnelRouteForPort(port: number): Promise<boolean> {
  const tailscaleBin = await getTailscaleBinary();
  const { stdout } = await runExec(tailscaleBin, ["funnel", "status", "--json"], {
    maxBuffer: 200_000,
    timeoutMs: 5_000,
  });
  const parsed = stdout ? parsePossiblyNoisyJsonObject(stdout) : {};
  for (const proxy of funnelStatusBackendsForPort(parsed)) {
    if (tailscaleProxyMatchesLoopbackPort(proxy, port)) {
      return true;
    }
  }
  return false;
}

const TAILSCALE_LOOPBACK_PROXY_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function tailscaleProxyMatchesLoopbackPort(proxy: string, port: number): boolean {
  // Tailscale stores the Proxy field as a full URL string (e.g.
  // "http://127.0.0.1:18789", "http://127.0.0.1:18789/",
  // "https+insecure://localhost:18789/api"), or as the bare forms accepted
  // by `tailscale funnel/serve` ("localhost:18789", "18789"). Strip any
  // RFC 3986 scheme (ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) "://") and
  // any trailing path before host/port match — covers documented Tailscale
  // target schemes such as `http`, `https`, and `https+insecure`.
  const stripped = proxy.replace(/^[a-z][a-z0-9+\-.]*:\/\//i, "").replace(/\/.*$/, "");
  if (stripped === String(port)) {
    return true;
  }
  const sep = stripped.lastIndexOf(":");
  if (sep < 0) {
    return false;
  }
  const host = stripped.slice(0, sep);
  const portStr = stripped.slice(sep + 1);
  if (portStr !== String(port)) {
    return false;
  }
  return TAILSCALE_LOOPBACK_PROXY_HOSTS.has(host);
}

function funnelStatusBackendsForPort(status: Record<string, unknown>): Set<string> {
  const backends = new Set<string>();
  const allowFunnel = (status as { AllowFunnel?: Record<string, unknown> }).AllowFunnel ?? {};
  const enabledHosts = new Set(
    Object.entries(allowFunnel)
      .filter(([, value]) => value === true)
      .map(([host]) => host),
  );
  if (enabledHosts.size === 0) {
    return backends;
  }
  for (const [host, handlers] of Object.entries(readRecord(status.Web) ?? {})) {
    if (!enabledHosts.has(host)) {
      continue;
    }
    const handlerEntries = readRecord(readRecord(handlers)?.Handlers);
    for (const handler of Object.values(handlerEntries ?? {})) {
      const proxy = (handler as { Proxy?: unknown })?.Proxy;
      if (typeof proxy === "string" && proxy.length > 0) {
        backends.add(proxy);
      }
    }
  }
  return backends;
}

function parseWhoisIdentity(payload: Record<string, unknown>): TailscaleWhoisIdentity | null {
  const userProfile =
    readRecord(payload.UserProfile) ?? readRecord(payload.userProfile) ?? readRecord(payload.User);
  const login =
    normalizeOptionalString(userProfile?.LoginName) ??
    normalizeOptionalString(userProfile?.Login) ??
    normalizeOptionalString(userProfile?.login) ??
    normalizeOptionalString(payload.LoginName) ??
    normalizeOptionalString(payload.login);
  if (!login) {
    return null;
  }
  const name =
    normalizeOptionalString(userProfile?.DisplayName) ??
    normalizeOptionalString(userProfile?.Name) ??
    normalizeOptionalString(userProfile?.displayName) ??
    normalizeOptionalString(payload.DisplayName) ??
    normalizeOptionalString(payload.name);
  return { login, name };
}

function readCachedWhois(ip: string, now: number): TailscaleWhoisIdentity | null | undefined {
  const validNow = asDateTimestampMs(now);
  if (validNow === undefined) {
    return undefined;
  }
  const cached = whoisCache.get(ip);
  if (!cached) {
    return undefined;
  }
  if (cached.expiresAt <= validNow) {
    whoisCache.delete(ip);
    return undefined;
  }
  return cached.value;
}

function writeCachedWhois(ip: string, value: TailscaleWhoisIdentity | null, ttlMs: number): void {
  const expiresAt = resolveExpiresAtMsFromDurationMs(ttlMs);
  if (expiresAt !== undefined) {
    whoisCache.set(ip, { value, expiresAt });
  }
}

export async function readTailscaleWhoisIdentity(
  ip: string,
  exec: typeof runExec = runExec,
  opts?: { timeoutMs?: number; cacheTtlMs?: number; errorTtlMs?: number },
): Promise<TailscaleWhoisIdentity | null> {
  const normalized = ip.trim();
  if (!normalized) {
    return null;
  }
  const cacheTtlMs = opts?.cacheTtlMs ?? 60_000;
  const errorTtlMs = opts?.errorTtlMs ?? 5_000;
  const now = Date.now();
  if (cacheTtlMs > 0) {
    const cached = readCachedWhois(normalized, now);
    if (cached !== undefined) {
      return cached;
    }
  }

  try {
    const tailscaleBin = await getTailscaleBinary();
    const result = await exec(tailscaleBin, ["whois", "--json", normalized], {
      timeoutMs: opts?.timeoutMs ?? 5_000,
      maxBuffer: 200_000,
    });
    const parsed = result.stdout ? parsePossiblyNoisyJsonObject(result.stdout) : {};
    const identity = parseWhoisIdentity(parsed);
    if (cacheTtlMs > 0) {
      writeCachedWhois(normalized, identity, cacheTtlMs);
    }
    return identity;
  } catch {
    if (errorTtlMs > 0) {
      writeCachedWhois(normalized, null, errorTtlMs);
    }
    return null;
  }
}
