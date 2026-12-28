import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import {
  clampPositiveTimerTimeoutMs,
  resolvePositiveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { racePromiseWithAbortSignal, sleepWithAbort } from "@openclaw/retry";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import type { ModelProviderLocalServiceConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  collectErrorGraphCandidates,
  hasErrnoCode,
  readErrorCauses,
  toErrorObject,
} from "../infra/errors.js";
import {
  fetchConfiguredLocalOriginWithSsrFGuard,
  type GuardedFetchResult,
} from "../infra/net/fetch-guard.js";
import { dropBodyHeaders } from "../infra/net/redirect-headers.js";
import { ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "../infra/net/ssrf.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import type { Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  assertProviderAuthAuthority,
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import { shouldDetachChildForProcessTree } from "../process/child-process-tree.js";
import { prepareOomScoreAdjustedSpawnPreservingExecEnv as prepareLocalServiceSpawn } from "../process/linux-oom-score.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import {
  captureLocalServiceOutput,
  createLocalServiceError,
  createLocalServiceLease,
  type LocalServiceDiagnostics,
} from "./provider-local-service-diagnostics.js";
import {
  forceStopLocalServiceProcess,
  hasLocalServiceProcessExited,
  stopLocalServiceProcess,
  trackLocalServiceProcess,
  unrefLocalServiceOutput,
  type ManagedLocalServiceProcess,
} from "./provider-local-service-process.js";
import {
  getModelProviderLocalServiceReconciler,
  LOCAL_SERVICE_RECONCILE_FETCH,
  type LocalServiceReconcileFetch,
} from "./provider-local-service-reconcile.js";
import type {
  AcquireConfiguredProviderLocalService,
  ProviderLocalServiceLease,
  ProviderLocalServiceTarget,
} from "./provider-local-service-target.js";
import {
  configuredHealthHeaders,
  resolveConfiguredProviderLocalServiceTarget,
} from "./provider-local-service-target.js";
import { setManagedProviderLocalServicesStop } from "./provider-runtime-lifecycle.js";
import {
  unwrapHeadersInitSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "./provider-secret-egress.js";

const log = createSubsystemLogger("provider-local-service");
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const PROBE_INTERVAL_MS = 250;

const SDK_PLATFORM_NAMES = new Map([
  ["android", "Android"],
  ["darwin", "MacOS"],
  ["freebsd", "FreeBSD"],
  ["linux", "Linux"],
  ["openbsd", "OpenBSD"],
  ["win32", "Windows"],
]);
const SDK_ARCH_NAMES = new Map([
  ["x32", "x32"],
  ["x86_64", "x64"],
  ["x64", "x64"],
  ["arm", "arm"],
  ["aarch64", "arm64"],
  ["arm64", "arm64"],
  ["", "unknown"],
]);

const MODEL_PROVIDER_LOCAL_SERVICE_SYMBOL = Symbol.for("openclaw.modelProviderLocalService");

type ModelWithProviderLocalService = {
  [MODEL_PROVIDER_LOCAL_SERVICE_SYMBOL]?: ProviderLocalServiceTarget["service"];
};

type ManagedLocalService = {
  origin?: string;
  // Only trust discovery alone for a worker we started because discovery was down.
  process?: ManagedLocalServiceProcess & { discoveryDownAtStart?: boolean };
  processStop?: Promise<void>;
  stopping?: { promise?: Promise<void> };
  starting?: Promise<void>;
  startupAbort?: AbortController;
  active: number;
  idleTimer?: NodeJS.Timeout;
  diagnostics?: LocalServiceDiagnostics;
};

const services = new Map<string, ManagedLocalService>();
let exitHandlerInstalled = false;

function syncServiceLifecycle() {
  setManagedProviderLocalServicesStop(
    services.size ? stopManagedProviderLocalServices : undefined,
    (origin) => [...services.values()].some((service) => service.origin === origin),
  );
}

type ServiceAcquisition = ProviderLocalServiceTarget & { pendingRequestUrl?: string };

export function createConfiguredProviderLocalServiceAcquirer(
  getConfig: () => OpenClawConfig,
): AcquireConfiguredProviderLocalService {
  return async (target: ServiceAcquisition, signal) => {
    const resolved = resolveConfiguredProviderLocalServiceTarget(getConfig(), target);
    return resolved
      ? await ensureProviderLocalServiceWithDiagnostics(
          { ...resolved, pendingRequestUrl: target.pendingRequestUrl ?? resolved.baseUrl },
          signal,
        )
      : undefined;
  };
}

export function attachModelProviderLocalService<TModel extends object>(
  model: TModel,
  service: ProviderLocalServiceTarget["service"],
): TModel {
  if (!service) {
    return model;
  }
  return { ...model, [MODEL_PROVIDER_LOCAL_SERVICE_SYMBOL]: service };
}

export function getModelProviderLocalService(model: object): ProviderLocalServiceTarget["service"] {
  return (model as ModelWithProviderLocalService)[MODEL_PROVIDER_LOCAL_SERVICE_SYMBOL];
}

export async function ensureModelProviderLocalService(
  model: Model,
  probeHeaders?: HeadersInit,
  signal?: AbortSignal | null,
  pendingRequestUrl?: string,
): Promise<ProviderLocalServiceLease | undefined> {
  const headers = buildHealthProbeHeaders(omitNullRequestHeaders(model.headers), probeHeaders);
  const service = getModelProviderLocalService(model);
  const diagnosticHeaders = service ? new Headers(headers) : undefined;
  if (diagnosticHeaders) {
    const platform = process.platform.toLowerCase();
    const arch = process.arch;
    const sdkHeaderValues = {
      "x-stainless-arch": SDK_ARCH_NAMES.get(arch) ?? `other:${arch}`,
      "x-stainless-lang": "js",
      "x-stainless-os": platform.includes("ios")
        ? "iOS"
        : (SDK_PLATFORM_NAMES.get(platform) ?? (platform ? `Other:${platform}` : "Unknown")),
      "x-stainless-retry-count": "0",
      "x-stainless-runtime": "node",
    };
    for (const [name, value] of Object.entries(sdkHeaderValues)) {
      if (diagnosticHeaders.get(name) === value) {
        diagnosticHeaders.delete(name);
      }
    }
  }

  return await ensureProviderLocalServiceWithDiagnostics(
    attachProviderAuthAuthority(
      {
        providerId: model.provider,
        baseUrl: model.baseUrl,
        pendingRequestUrl,
        headers,
        service,
        reconcile: getModelProviderLocalServiceReconciler(model),
      },
      getProviderAuthAuthority(model),
    ),
    signal,
    diagnosticHeaders,
    headers,
  );
}

export async function ensureProviderLocalService(
  target: ProviderLocalServiceTarget,
  signal?: AbortSignal | null,
): Promise<ProviderLocalServiceLease | undefined> {
  return await ensureProviderLocalServiceWithDiagnostics(target, signal);
}

async function ensureProviderLocalServiceWithDiagnostics(
  target: ServiceAcquisition,
  signal?: AbortSignal | null,
  diagnosticHeaders?: Headers,
  requestHeaders?: Headers,
): Promise<ProviderLocalServiceLease | undefined> {
  const lease = await acquireProviderLocalService(target, signal, diagnosticHeaders);
  if (!lease || !target.reconcile) {
    return lease;
  }
  const { baseUrl } = target;
  const authorization = requestHeaders?.get("authorization");
  const apiKey = requestHeaders?.get("x-api-key");
  let active = true;
  const assertCurrent = () => {
    if (!active) {
      throw new Error("Local service reconciliation already finished");
    }
    throwIfAborted(signal);
    assertProviderAuthAuthority(target);
  };
  const fetchLocal: LocalServiceReconcileFetch = async ({ url, timeoutMs, auditContext, body }) => {
    assertCurrent();
    const origin = new URL(baseUrl).origin;
    const destination = new URL(url);
    if (destination.origin !== origin || origin === "null") {
      throw new Error("Local service reconciliation must stay on the configured origin");
    }
    const headers = unwrapHeadersInitSentinelsForProviderEgress(
      {
        ...(authorization ? { authorization } : {}),
        ...(apiKey ? { "x-api-key": apiKey } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      "to reconcile a local model service",
    );
    return await fetchConfiguredLocalOriginWithSsrFGuard({
      url: destination.href,
      configuredLocalOriginBaseUrl: origin,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(origin),
      beforeRequest: assertCurrent,
      signal: signal ?? undefined,
      capture: false,
      maxRedirects: 0,
      timeoutMs,
      auditContext,
      init: { method: body === undefined ? "GET" : "POST", headers, body },
    });
  };
  try {
    const context = {
      baseUrl,
      signal: signal ?? undefined,
      ...(authorization || apiKey ? { [LOCAL_SERVICE_RECONCILE_FETCH]: fetchLocal } : {}),
    };
    await target.reconcile(context);
    assertCurrent();
  } catch (error) {
    lease.release();
    throw error;
  } finally {
    active = false;
  }
  return lease;
}

async function acquireProviderLocalService(
  target: ServiceAcquisition,
  signal?: AbortSignal | null,
  diagnosticHeaders?: Headers,
): Promise<ProviderLocalServiceLease | undefined> {
  const service = target.service;
  if (!service) {
    return undefined;
  }
  throwIfAborted(signal);

  if (!path.isAbsolute(service.command)) {
    throw new Error(
      `models.providers.${target.providerId}.localService.command must be an absolute path`,
    );
  }
  const healthUrl = resolveHealthUrl(service, target.baseUrl);
  const providerHeaders = buildHealthProbeHeaders(target.headers);
  const origin = URL.parse(target.baseUrl)?.origin;
  const sameOrigin = Boolean(
    origin && origin !== "null" && URL.parse(healthUrl)?.origin === origin,
  );
  const outputHeaders = diagnosticHeaders ?? providerHeaders;
  const key = localServiceKey(target.providerId, service, healthUrl);
  installExitHandler();
  let current = services.get(key);
  while (current?.stopping) {
    await waitForAbort(stopManagedService(key, current, "reacquire"), signal);
    throwIfAborted(signal);
    current = services.get(key);
  }
  const managed = current ?? { active: 0, origin };
  services.set(key, managed);
  syncServiceLifecycle();
  clearIdleTimer(managed);
  managed.active += 1;

  let released = false;
  let leasedProcess: ManagedLocalServiceProcess | undefined;
  let ownsStartup = false;
  let credentialRevoked = false;
  const authority = getProviderAuthAuthority(target);
  const assertAuthCurrent = authority
    ? () => {
        try {
          authority();
        } catch (error) {
          credentialRevoked = true;
          throw error;
        }
      }
    : undefined;
  const checkReadiness = async (probeSignal?: AbortSignal | null) => {
    throwIfAborted(probeSignal);
    assertAuthCurrent?.();
    const healthHeaders = sameOrigin
      ? providerHeaders
      : configuredHealthHeaders(service, providerHeaders, (value) =>
          unwrapSecretSentinelsForProviderEgress(value, HEALTH_BOUNDARY),
        );
    const result = await probeHealth(healthUrl, healthHeaders, probeSignal, assertAuthCurrent);
    if (
      sameOrigin ||
      (result.status !== 401 && result.status !== 403) ||
      !origin ||
      origin === "null" ||
      healthHeaders?.has("authorization") ||
      healthHeaders?.has("x-api-key") ||
      !(providerHeaders?.has("authorization") || providerHeaders?.has("x-api-key"))
    ) {
      return { ok: result.ok };
    }
    const apiUrl = new URL(target.baseUrl);
    const basePath = apiUrl.pathname;
    const requestUrl = URL.parse(target.pendingRequestUrl ?? "");
    const pending = requestUrl?.origin === origin;
    throwIfAborted(probeSignal);
    assertAuthCurrent?.();
    apiUrl.search = "";
    apiUrl.hash = "";
    apiUrl.pathname = apiUrl.pathname.replace(/\/+$/u, "") + "/models";
    const fallback = await probeHealth(
      apiUrl.href,
      providerHeaders,
      probeSignal,
      assertAuthCurrent,
      "GET",
    );
    if (pending && backendUnavailable(fallback)) {
      return { ok: false, discoveryDown: true };
    }
    // A proxy can serve a static catalog even while inference is offline. Check
    // the actual route without sending a prompt, replaying a POST or following a redirect.
    if (
      fallback.ok &&
      pending &&
      requestUrl &&
      requestUrl.pathname !== basePath &&
      requestUrl.pathname !== apiUrl.pathname &&
      !managed.process?.discoveryDownAtStart
    ) {
      assertAuthCurrent?.();
      requestUrl.search = "";
      requestUrl.hash = "";
      const route = await probeHealth(
        requestUrl.href,
        providerHeaders,
        probeSignal,
        assertAuthCurrent,
        "HEAD",
      );
      if (backendUnavailable(route)) {
        return { ok: false };
      }
    }
    const unavailable =
      fallback.status === 404 ||
      fallback.status === 405 ||
      fallback.status === 501 ||
      fallback.status === 401 ||
      fallback.status === 403;
    return { ok: fallback.ok || (pending && unavailable), denied: result.status };
  };
  const release = () => {
    if (released) {
      return;
    }
    released = true;
    if (leasedProcess) {
      leasedProcess.issuedLeases -= 1;
    }
    managed.active -= 1;
    scheduleIdleStop(key, managed, service);
  };
  const leaseFor = (owned: ManagedLocalServiceProcess | undefined) => {
    leasedProcess = owned;
    if (owned) {
      owned.issuedLeases += 1;
    }
    return createLocalServiceLease(
      release,
      owned ? managed.diagnostics : undefined,
      providerHeaders,
      outputHeaders,
    );
  };

  try {
    target.onReadinessWait?.(true);
    try {
      const currentProcess = managed.process;
      const healthy =
        currentProcess &&
        !managed.processStop &&
        !hasLocalServiceProcessExited(currentProcess.child)
          ? (await checkReadiness(signal)).ok
          : false;
      assertCurrentServiceAcquisition(key, managed, signal);
      assertAuthCurrent?.();
      if (
        !managed.starting &&
        currentProcess &&
        (healthy || currentProcess.issuedLeases > 0) &&
        managed.process === currentProcess &&
        !managed.processStop &&
        !hasLocalServiceProcessExited(currentProcess.child)
      ) {
        return leaseFor(currentProcess);
      }
      if (!managed.starting) {
        ownsStartup = true;
        const startup = {
          key,
          provider: target.providerId,
          service,
          healthUrl,
          checkReadiness,
          outputHeaders,
          managed,
          assertAuthCurrent,
        };
        managed.starting = runInDetachedAsyncContext(() => {
          const startupAbort = new AbortController();
          managed.startupAbort = startupAbort;
          return startAndWaitForLocalService({ ...startup, signal: startupAbort.signal }).finally(
            () => {
              managed.starting = undefined;
              if (managed.startupAbort === startupAbort) {
                managed.startupAbort = undefined;
              }
            },
          );
        });
      }
      await waitForAbort(managed.starting, signal);
      ownsStartup = false;
      assertCurrentServiceAcquisition(key, managed, signal);
      assertAuthCurrent?.();
      return leaseFor(
        managed.process && !hasLocalServiceProcessExited(managed.process.child)
          ? managed.process
          : undefined,
      );
    } finally {
      target.onReadinessWait?.(false);
    }
  } catch (error) {
    const abortingStartup = isAbortForSignal(error, signal) && Boolean(managed.starting);
    release();
    if (isAbortForSignal(error, signal)) {
      if (abortingStartup && managed.active === 0) {
        managed.startupAbort?.abort(toAbortError(signal));
        await stopManagedService(key, managed, "startup-aborted");
      }
    } else if (!credentialRevoked || ownsStartup) {
      await stopManagedService(key, managed, "startup-failed");
    }
    throw error;
  }
}

function assertCurrentServiceAcquisition(
  key: string,
  managed: ManagedLocalService,
  signal?: AbortSignal | null,
): void {
  throwIfAborted(signal);
  if (managed.stopping || services.get(key) !== managed) {
    throw new Error("Local model service stopped during acquisition");
  }
}

export async function stopManagedProviderLocalServices(): Promise<void> {
  await Promise.all(
    [...services].map(([key, managed]) => stopManagedService(key, managed, "host-shutdown")),
  );
}

export function getManagedProviderLocalServiceDiagnosticsForTest(): LocalServiceDiagnostics[] {
  return [...services.values()]
    .map((managed) => managed.diagnostics)
    .filter((value): value is LocalServiceDiagnostics => value !== undefined);
}

function resolveHealthUrl(service: ModelProviderLocalServiceConfig, baseUrl: string): string {
  return service.healthUrl?.trim() || `${baseUrl.replace(/\/+$/, "")}/models`;
}

function localServiceKey(
  provider: string,
  service: ModelProviderLocalServiceConfig,
  healthUrl: string,
): string {
  return JSON.stringify({
    provider,
    command: service.command,
    args: service.args ?? [],
    cwd: service.cwd ?? "",
    envHash: hashStringRecord(service.env),
    healthUrl,
  });
}

function hashStringRecord(record: Record<string, string> | undefined): string {
  const sorted = Object.entries(record ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function buildHealthProbeHeaders(...inputs: (HeadersInit | undefined)[]): Headers | undefined {
  const headers = new Headers();
  for (const input of inputs) {
    if (!input) {
      continue;
    }
    for (const [key, value] of new Headers(input)) {
      if (value.trim().length > 0 && value.trim().toLowerCase() !== "null") {
        headers.set(key, value);
      }
    }
  }
  return [...headers].length > 0 ? headers : undefined;
}

const HEALTH_BOUNDARY = "to check local model provider health";

type ProbeResult = { ok: boolean; status?: number; refused?: boolean };

function backendUnavailable(result: ProbeResult) {
  return result.refused || result.status === 502 || result.status === 503 || result.status === 504;
}

function readinessHeaders(headers?: HeadersInit) {
  if (!headers) {
    return undefined;
  }
  const probe = new Headers(headers);
  // A GET has no request body. Preserve the configured representation and auth.
  probe.delete("content-length");
  probe.delete("transfer-encoding");
  return probe;
}

async function probeHealth(
  url: string,
  headers: HeadersInit | undefined,
  signal?: AbortSignal | null,
  assertAuthCurrent?: () => void,
  apiProbe?: "GET" | "HEAD",
): Promise<ProbeResult> {
  throwIfAborted(signal);
  const egressHeaders = unwrapHeadersInitSentinelsForProviderEgress(
    apiProbe ? dropBodyHeaders(headers) : readinessHeaders(headers),
    HEALTH_BOUNDARY,
  );
  let guarded: GuardedFetchResult | undefined;
  let credentialRevoked = false;
  try {
    guarded = await fetchConfiguredLocalOriginWithSsrFGuard({
      url,
      configuredLocalOriginBaseUrl: url,
      init: { ...(apiProbe ? { method: apiProbe } : {}), headers: egressHeaders },
      originBoundHeaderNames: egressHeaders ? [...new Headers(egressHeaders).keys()] : undefined,
      signal: signal ?? undefined,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      policy: { allowPrivateNetwork: true },
      maxRedirects: apiProbe ? 0 : 20,
      capture: false,
      beforeRequest: () => {
        try {
          assertAuthCurrent?.();
        } catch (error) {
          credentialRevoked = true;
          throw error;
        }
      },
    });
    return { ok: guarded.response.ok, status: guarded.response.status };
  } catch (error) {
    if (credentialRevoked) {
      throw error;
    }
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    return {
      ok: false,
      refused: collectErrorGraphCandidates(error, readErrorCauses).some((cause) =>
        hasErrnoCode(cause, "ECONNREFUSED"),
      ),
    };
  } finally {
    await guarded?.release();
  }
}

async function startAndWaitForLocalService(params: {
  key: string;
  provider: string;
  service: NonNullable<ProviderLocalServiceTarget["service"]>;
  healthUrl: string;
  checkReadiness: (
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; denied?: number; discoveryDown?: boolean }>;
  outputHeaders: Headers | undefined;
  managed: ManagedLocalService;
  signal: AbortSignal;
  assertAuthCurrent?: () => void;
}): Promise<void> {
  const { key, provider, service, healthUrl, checkReadiness, managed, signal, assertAuthCurrent } =
    params;
  const { ok, denied, discoveryDown } = await checkReadiness(signal);
  assertCurrentServiceAcquisition(key, managed, signal);
  if (ok) {
    return;
  }
  if (!managed.process && denied) {
    throw new Error(
      `Local readiness returned HTTP ${denied} and the API models check failed. For implicit credentials, keep localService.healthUrl on the same origin as baseUrl, or configure a limited provider header accepted by both services.`,
    );
  }
  if (managed.process) {
    if (
      !managed.processStop &&
      managed.process.issuedLeases > 0 &&
      !hasLocalServiceProcessExited(managed.process.child)
    ) {
      return;
    }
    log.info(`restarting unhealthy ${provider} local service`);
    await stopManagedProcess(managed, signal);
  }

  const startedAt = Date.now();
  const diagnostics: LocalServiceDiagnostics = {
    serverName:
      service.providerName ??
      provider.replace(/[-_]+/gu, " ").replace(/^local(?: server)?$/iu, "local model"),
    healthUrl,
    stderrTail: "",
  };
  managed.diagnostics = diagnostics;
  assertCurrentServiceAcquisition(key, managed, signal);
  assertAuthCurrent?.();
  log.info(`starting ${provider} local service: ${service.command}`);
  const serviceEnv = service.env ? mergeProcessEnv([process.env, service.env]) : process.env;
  const preparedSpawn = prepareLocalServiceSpawn(service.command, service.args ?? [], {
    env: serviceEnv,
  });
  const child = spawn(preparedSpawn.command, preparedSpawn.args, {
    cwd: service.cwd,
    env: preparedSpawn.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: shouldDetachChildForProcessTree(),
  });
  const owned = trackLocalServiceProcess(child);
  managed.process = owned;
  managed.process.discoveryDownAtStart = discoveryDown;
  diagnostics.pid = child.pid;
  diagnostics.waitForExit = (waitSignal) => once(child, "exit", { signal: waitSignal });
  child.stdout?.resume();
  captureLocalServiceOutput(child, diagnostics, service, params.outputHeaders);
  child.unref();
  child.once("exit", (code, signalLocal) => {
    const exit = { code, signal: signalLocal };
    log.info(
      `${provider} local service exited: ${signalLocal ? `signal=${signalLocal}` : `code=${code ?? 0}`}`,
    );
    diagnostics.exit = exit;
  });
  const spawnError = await waitForSpawnResult(child, signal);
  if (spawnError) {
    throw createLocalServiceError(
      diagnostics,
      `could not start (${spawnError.message})`,
      spawnError,
    );
  }
  diagnostics.spawnedAt = Date.now();

  const readyTimeoutMs = resolvePositiveTimerTimeoutMs(
    service.readyTimeoutMs,
    DEFAULT_READY_TIMEOUT_MS,
  );
  const deadline = monotonicNow() + readyTimeoutMs;
  for (;;) {
    if ((await checkReadiness(signal)).ok) {
      diagnostics.readyAt = Date.now();
      unrefLocalServiceOutput(child);
      log.info(
        `${provider} local service ready: pid=${diagnostics.pid ?? "unknown"} spawnMs=${diagnostics.spawnedAt - startedAt} readyMs=${diagnostics.readyAt - startedAt}`,
      );
      return;
    }
    if (diagnostics.exit) {
      throw createLocalServiceError(diagnostics, "stopped during startup");
    }
    if (monotonicNow() >= deadline) {
      throw createLocalServiceError(diagnostics, "did not become ready in time");
    }
    await sleepWithAbort(PROBE_INTERVAL_MS, signal, { ref: false });
  }
}

function scheduleIdleStop(
  key: string,
  managed: ManagedLocalService,
  service: ModelProviderLocalServiceConfig,
) {
  if (managed.stopping || services.get(key) !== managed) {
    return;
  }
  const idleStopMs = clampPositiveTimerTimeoutMs(service.idleStopMs);
  if (managed.active > 0) {
    return;
  }
  if (!managed.process) {
    if (!managed.starting) {
      services.delete(key);
      syncServiceLifecycle();
    }
    return;
  }
  if (idleStopMs === undefined) {
    return;
  }
  managed.idleTimer = runInDetachedAsyncContext(() =>
    setTimeout(() => {
      if (managed.active === 0) {
        void stopManagedService(key, managed, "idle").catch((error: unknown) => {
          log.warn("idle local model service shutdown failed", {
            error: toErrorObject(error, "Local model service shutdown failed").message,
          });
        });
      }
    }, idleStopMs),
  );
  managed.idleTimer.unref();
}

function clearIdleTimer(managed: ManagedLocalService) {
  if (managed.idleTimer) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }
}

function stopManagedService(
  key: string,
  managed: ManagedLocalService,
  reason: string,
): Promise<void> {
  const stopping = (managed.stopping ??= {});
  if (stopping.promise) {
    return stopping.promise;
  }
  clearIdleTimer(managed);
  const starting = managed.starting;
  const startupAbort = managed.startupAbort;
  managed.startupAbort = undefined;
  const pending = Promise.resolve()
    .then(async () => {
      startupAbort?.abort(new Error(`local service stopped: ${reason}`));
      if (managed.process && !hasLocalServiceProcessExited(managed.process.child)) {
        log.info(`stopping local model service: reason=${reason}`);
      }
      await starting?.catch(() => {});
      await stopManagedProcess(managed);
      if (services.get(key) === managed) {
        services.delete(key);
      }
      syncServiceLifecycle();
    })
    .catch((error: unknown) => {
      stopping.promise = undefined;
      if (managed.stopping === stopping) {
        managed.stopping = undefined;
      }
      throw error;
    });
  stopping.promise = pending;
  return pending;
}

async function stopManagedProcess(managed: ManagedLocalService, signal?: AbortSignal) {
  throwIfAborted(signal);
  const owned = managed.process;
  if (!owned) {
    return;
  }
  if (!managed.processStop) {
    managed.processStop = Promise.resolve()
      .then(() => stopLocalServiceProcess(owned))
      .then(() => {
        managed.process = undefined;
        managed.processStop = undefined;
      })
      .catch((error: unknown) => {
        managed.processStop = undefined;
        throw error;
      });
  }
  await waitForAbort(managed.processStop, signal);
}

function forceStopManagedService(key: string, managed: ManagedLocalService) {
  clearIdleTimer(managed);
  const owned = managed.process;
  managed.process = undefined;
  if (services.get(key) === managed) {
    services.delete(key);
  }
  if (owned) {
    forceStopLocalServiceProcess(owned);
  }
}

function installExitHandler() {
  if (exitHandlerInstalled) {
    return;
  }
  exitHandlerInstalled = true;
  registerProcessExitCleanup(() => {
    for (const [key, managed] of services) {
      forceStopManagedService(key, managed);
    }
    setManagedProviderLocalServicesStop(undefined);
  });
}

function toAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw toAbortError(signal);
  }
}

function isAbortForSignal(error: unknown, signal?: AbortSignal | null): boolean {
  return (
    Boolean(signal?.aborted) &&
    (error === signal?.reason || (error instanceof Error && error.name === "AbortError"))
  );
}

function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  throwIfAborted(signal);
  if (!signal) {
    return promise;
  }
  return racePromiseWithAbortSignal(promise, signal, toAbortError);
}

function waitForSpawnResult(
  child: ChildProcess,
  signal?: AbortSignal | null,
): Promise<Error | undefined> {
  throwIfAborted(signal);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      child.off("error", onError);
      child.off("spawn", onSpawn);
      signal?.removeEventListener("abort", onAbort);
      resolve(error);
    };
    const onError = (error: Error) => finish(error);
    const onSpawn = () => finish();
    const onAbort = () => finish(toAbortError(signal));
    child.once("error", onError);
    child.once("spawn", onSpawn);
    signal?.addEventListener("abort", onAbort, { once: true });
    setImmediate(() => {
      if (child.pid) {
        finish();
      }
    });
  });
}
