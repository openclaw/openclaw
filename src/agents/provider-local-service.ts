import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { resolvePositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { sleepWithAbort } from "@openclaw/retry";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
  registerRuntimeConfigSnapshotPreparer,
} from "../config/runtime-snapshot.js";
import type { ModelProviderLocalServiceConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { toErrorObject } from "../infra/errors.js";
import { onHostPowerSourceChange } from "../infra/host-power.js";
import {
  fetchConfiguredLocalOriginWithSsrFGuard,
  type GuardedFetchResult,
} from "../infra/net/fetch-guard.js";
import { SsrFBlockedError } from "../infra/net/ssrf.js";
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
import { sessionChanges } from "../sessions/session-row-changes.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { monotonicNow } from "../shared/monotonic-time.js";
import {
  checkLocalAiRouterHealth,
  isLocalAiRouter,
  isSameOrigin,
  resolveLocalAiModel,
  resolvePublishedLocalAiRoute,
  unloadIdleLocalAiModel,
  unloadLocalAiModelsAtStop,
  type LocalAiModel,
  type LocalAiRoute,
  type LocalAiRouterCallResult,
} from "./llama-cpp-router.js";
import { resolveLocalModelUnloadAfterMs, unloadAfterDependsOnPower } from "./local-model-policy.js";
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
  throwIfAborted,
  toAbortError,
  trackLocalServiceProcess,
  unrefLocalServiceOutput,
  waitForAbort,
  type ManagedLocalServiceProcess,
} from "./provider-local-service-process.js";
import { getModelProviderLocalServiceReconciler } from "./provider-local-service-reconcile.js";
import type {
  AcquireConfiguredProviderLocalService,
  ProviderLocalServiceLease,
  ProviderLocalServiceTarget,
} from "./provider-local-service-target.js";
import { resolveConfiguredProviderLocalServiceTarget } from "./provider-local-service-target.js";
import {
  setManagedProviderLocalServicesStop,
  type ManagedProviderLocalServicesStopOptions,
} from "./provider-runtime-lifecycle.js";
import { unwrapHeadersInitSentinelsForProviderEgress } from "./provider-secret-egress.js";

const log = createSubsystemLogger("provider-local-service");
export const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const PROBE_INTERVAL_MS = 250;
// Node timers don't advance during sleep on Linux, so idle deadlines are wall-clock and rechecked.
const IDLE_RECHECK_MS = 60_000;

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
  providerId: string;
  origin?: string;
  process?: ManagedLocalServiceProcess;
  processStop?: Promise<void>;
  stopping?: { promise?: Promise<void> };
  starting?: Promise<void>;
  startupAbort?: AbortController;
  /** The start's health checks are a chat-open preload's until a request joins the start. */
  startupForChatPreload?: boolean;
  active: number;
  idleTimer?: NodeJS.Timeout;
  idleSince?: number;
  idleStopMs?: number;
  diagnostics?: LocalServiceDiagnostics;
  /** The Windows app's Local AI model: OpenClaw unloads it from the app's router, starts nothing. */
  localAi?: LocalAiModel;
  localAiRoute?: LocalAiRoute;
  localAiSent?: { authorization?: string };
  localAiRouter?: Promise<boolean>;
  firstUse?: object;
  unloadFailed?: boolean;
};

export type LocalAiLease = {
  release: (refused?: boolean) => void;
  sent: (authorization?: string) => void;
};

const services = new Map<string, ManagedLocalService>();
const localAiUnloads = new Map<string, Promise<boolean>>();
const runHolds = new Map<string, number>();
let exitHandlerInstalled = false;
let idlePolicyWatchInstalled = false;
let stopWatchingPowerSource: (() => void) | undefined;

function syncServiceLifecycle() {
  setManagedProviderLocalServicesStop(
    services.size ? stopManagedProviderLocalServices : undefined,
    (origin) => [...services.values()].some((service) => service.origin === origin),
  );
}

export function createConfiguredProviderLocalServiceAcquirer(
  getConfig: () => OpenClawConfig,
  { forChatPreload }: Pick<ProviderLocalServiceTarget, "forChatPreload"> = {},
): AcquireConfiguredProviderLocalService {
  return async (target, signal) => {
    const resolved = resolveConfiguredProviderLocalServiceTarget(
      getConfig(),
      target,
      forChatPreload,
    );
    return resolved ? await ensureProviderLocalService(resolved, signal) : undefined;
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

  const lease = await ensureProviderLocalServiceWithDiagnostics(
    attachProviderAuthAuthority(
      {
        providerId: model.provider,
        baseUrl: model.baseUrl,
        headers,
        service,
        reconcile: getModelProviderLocalServiceReconciler(model),
      },
      getProviderAuthAuthority(model),
    ),
    signal,
    diagnosticHeaders,
  );
  if (lease) {
    return lease;
  }
  const localAi = resolveSameOriginLocalAiModel(model);
  if (!localAi) {
    return undefined;
  }
  const authorization = headers?.get("authorization") ?? undefined;
  const { release, sent } = await leaseLocalAiModel(localAi, signal);
  return { release, dispatched: () => sent(authorization) };
}

function resolveSameOriginLocalAiModel(
  model: Pick<Model, "provider" | "baseUrl" | "id">,
): LocalAiModel | undefined {
  const localAi = resolveLocalAiModel(readIdlePolicyConfig(), model.provider, model.id);
  return localAi && isSameOrigin(model.baseUrl, localAi.baseUrl) ? localAi : undefined;
}

async function leaseLocalAiModel(
  model: LocalAiModel,
  signal?: AbortSignal | null,
): Promise<LocalAiLease> {
  const key = localAiKey(model);
  for (let unloading = localAiUnloads.get(key); unloading; unloading = localAiUnloads.get(key)) {
    await waitForAbort(unloading, signal);
  }
  throwIfAborted(signal);
  installIdlePolicyWatch();
  const counted = services.get(key);
  const managed: ManagedLocalService = counted ?? {
    providerId: model.provider,
    active: 0,
    origin: URL.parse(model.baseUrl)?.origin,
  };
  services.set(key, managed);
  const firstUse = counted ? undefined : {};
  managed.firstUse = firstUse;
  syncServiceLifecycle();
  managed.localAi = model;
  managed.localAiRoute = resolvePublishedLocalAiRoute(readIdlePolicyConfig(), model);
  managed.unloadFailed = undefined;
  clearIdleTimer(managed);
  managed.active += 1;
  let released = false;
  return {
    sent: (authorization) => {
      managed.localAiSent = { authorization };
      if (!managed.localAiRouter && managed.localAiRoute) {
        managed.localAiRouter = isLocalAiRouter(managed.localAiRoute, authorization);
      }
    },
    release: (refused = false) => {
      if (released) {
        return;
      }
      released = true;
      managed.active -= 1;
      if (
        (refused && firstUse && managed.firstUse === firstUse) ||
        (managed.active === 0 && !managed.localAiSent)
      ) {
        forgetLocalAiModel(key, managed);
        return;
      }
      scheduleIdleStop(key, managed, {});
    },
  };
}

export async function leaseHealthyLocalAiModel(
  model: LocalAiModel,
  prepare: (signal?: AbortSignal) => Promise<LocalAiRouterCallResult>,
  signal?: AbortSignal,
): Promise<{ lease: LocalAiLease } | { skip: string }> {
  const checked = await prepare(signal);
  if ("skip" in checked) {
    return checked;
  }
  if (!(await checkLocalAiRouterHealth(checked.call, signal))) {
    return { skip: "the local server did not pass its health check" };
  }
  return { lease: await leaseLocalAiModel(model, signal) };
}

function localAiKey(model: LocalAiModel): string {
  return JSON.stringify({
    localAi: model.provider,
    origin: new URL(model.baseUrl).origin,
    model: model.id,
  });
}

/**
 * Keeps a model's managed service, or the Windows app's Local AI model, loaded across an agent
 * run, including tool calls.
 */
export function holdModelProviderLocalService(
  model: Pick<Model, "provider" | "baseUrl" | "id">,
): (() => void) | undefined {
  const service = getModelProviderLocalService(model);
  const localAi = service ? undefined : resolveSameOriginLocalAiModel(model);
  let key: string;
  if (service) {
    key = localServiceKey(model.provider, service, resolveHealthUrl(service, model.baseUrl));
  } else if (localAi) {
    key = localAiKey(localAi);
  } else {
    return undefined;
  }
  runHolds.set(key, (runHolds.get(key) ?? 0) + 1);
  const held = services.get(key);
  if (held) {
    clearIdleTimer(held);
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (runHolds.get(key) ?? 1) - 1;
    if (remaining > 0) {
      runHolds.set(key, remaining);
      return;
    }
    runHolds.delete(key);
    const managed = services.get(key);
    if (managed) {
      scheduleIdleStop(key, managed, service ?? {});
    }
  };
}

export async function ensureProviderLocalService(
  target: ProviderLocalServiceTarget,
  signal?: AbortSignal | null,
): Promise<ProviderLocalServiceLease | undefined> {
  return await ensureProviderLocalServiceWithDiagnostics(target, signal);
}

async function ensureProviderLocalServiceWithDiagnostics(
  target: ProviderLocalServiceTarget,
  signal?: AbortSignal | null,
  diagnosticHeaders?: Headers,
): Promise<ProviderLocalServiceLease | undefined> {
  const lease = await acquireProviderLocalService(target, signal, diagnosticHeaders);
  if (!lease || !target.reconcile) {
    return lease;
  }
  try {
    await target.reconcile({ baseUrl: target.baseUrl, signal: signal ?? undefined });
    throwIfAborted(signal);
    assertProviderAuthAuthority(target);
  } catch (error) {
    lease.release();
    throw error;
  }
  return lease;
}

async function acquireProviderLocalService(
  target: ProviderLocalServiceTarget,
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
  const healthHeaders = buildHealthProbeHeaders(target.headers);
  const outputHeaders = diagnosticHeaders ?? healthHeaders;
  const key = localServiceKey(target.providerId, service, healthUrl);
  installExitHandler();
  installIdlePolicyWatch();
  let current = services.get(key);
  while (current?.stopping) {
    await waitForAbort(stopManagedService(key, current, "reacquire"), signal);
    throwIfAborted(signal);
    current = services.get(key);
  }
  const managed = current ?? {
    providerId: target.providerId,
    active: 0,
    origin: URL.parse(target.baseUrl)?.origin,
  };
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
      healthHeaders,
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
          ? await probeHealth(
              healthUrl,
              healthHeaders,
              signal,
              assertAuthCurrent,
              target.forChatPreload,
            )
          : false;
      assertCurrentServiceAcquisition(key, managed, signal);
      assertAuthCurrent?.();
      if (
        !managed.starting &&
        currentProcess &&
        (healthy || currentProcess.issuedLeases > 0 || target.forChatPreload) &&
        managed.process === currentProcess &&
        !managed.processStop &&
        !hasLocalServiceProcessExited(currentProcess.child)
      ) {
        // Another caller's lease keeps an unhealthy child running. A preload neither loads
        // anything into nor restarts a running child that fails its check.
        if (target.forChatPreload && !healthy) {
          release();
          return undefined;
        }
        return leaseFor(currentProcess);
      }
      if (!managed.starting) {
        ownsStartup = true;
        managed.startupForChatPreload = target.forChatPreload;
        const startup = {
          key,
          provider: target.providerId,
          service,
          healthUrl,
          healthHeaders,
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
      } else if (!target.forChatPreload) {
        // A request joined a preload's start: its remaining checks are the request's.
        managed.startupForChatPreload = undefined;
      }
      await waitForAbort(managed.starting, signal);
      ownsStartup = false;
      // A request's checks may have passed this start; a preload needs its own check to pass.
      if (
        target.forChatPreload &&
        !(await probeHealth(healthUrl, healthHeaders, signal, assertAuthCurrent, true))
      ) {
        release();
        return undefined;
      }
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
    } else if (target.forChatPreload && error instanceof SsrFBlockedError) {
      if (ownsStartup && managed.active === 0) {
        await stopManagedService(key, managed, "startup-failed");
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

export async function stopManagedProviderLocalServices(
  options?: ManagedProviderLocalServicesStopOptions,
): Promise<void> {
  const entries = [...services];
  const published = getRuntimeConfigSnapshot();
  const generation = getRuntimeConfigSnapshotMetadata();
  const localAi = options?.unloadLocalAiModels
    ? entries.flatMap(([key, managed]) =>
        managed.localAi && managed.localAiSent && managed.localAiRouter
          ? [
              {
                model: managed.localAi,
                route: published
                  ? resolvePublishedLocalAiRoute(published, managed.localAi)
                  : managed.localAiRoute,
                generation,
                authorization: managed.localAiSent.authorization,
                unloading: localAiUnloads.get(key),
                router: managed.localAiRouter,
              },
            ]
          : [],
      )
    : [];
  await Promise.all([
    ...entries.map(([key, managed]) => stopManagedService(key, managed, "host-shutdown")),
    unloadLocalAiModelsAtStop(localAi),
  ]);
}

export function getManagedProviderLocalServiceDiagnosticsForTest(): LocalServiceDiagnostics[] {
  return [...services.values()]
    .map((managed) => managed.diagnostics)
    .filter((value): value is LocalServiceDiagnostics => value !== undefined);
}

export function resolveHealthUrl(
  service: ModelProviderLocalServiceConfig,
  baseUrl: string,
): string {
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

async function probeHealth(
  url: string,
  headers: HeadersInit | undefined,
  signal?: AbortSignal | null,
  assertAuthCurrent?: () => void,
  forChatPreload = false,
): Promise<boolean> {
  throwIfAborted(signal);
  const egressHeaders = unwrapHeadersInitSentinelsForProviderEgress(
    headers,
    "to check local model provider health",
  );
  let guarded: GuardedFetchResult | undefined;
  let credentialRevoked = false;
  try {
    guarded = await fetchConfiguredLocalOriginWithSsrFGuard({
      url,
      configuredLocalOriginBaseUrl: url,
      init: { headers: egressHeaders },
      signal: signal ?? undefined,
      timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      policy: forChatPreload
        ? { allowedOrigins: [new URL(url).origin] }
        : { allowPrivateNetwork: true },
      maxRedirects: forChatPreload ? 0 : 20,
      requireDirectLoopback: forChatPreload,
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
    return guarded.response.ok;
  } catch (error) {
    if (credentialRevoked || (forChatPreload && error instanceof SsrFBlockedError)) {
      throw error;
    }
    if (signal?.aborted) {
      throw toAbortError(signal);
    }
    return false;
  } finally {
    await guarded?.release();
  }
}

async function startAndWaitForLocalService(params: {
  key: string;
  provider: string;
  service: NonNullable<ProviderLocalServiceTarget["service"]>;
  healthUrl: string;
  healthHeaders: HeadersInit | undefined;
  outputHeaders: Headers | undefined;
  managed: ManagedLocalService;
  signal: AbortSignal;
  assertAuthCurrent?: () => void;
}): Promise<void> {
  const { key, provider, service, healthUrl, healthHeaders, managed, signal, assertAuthCurrent } =
    params;
  const probeStartupHealth = async () => {
    const forChatPreload = managed.startupForChatPreload;
    try {
      return await probeHealth(healthUrl, healthHeaders, signal, assertAuthCurrent, forChatPreload);
    } catch (error) {
      if (
        !forChatPreload ||
        managed.startupForChatPreload ||
        !(error instanceof SsrFBlockedError)
      ) {
        throw error;
      }
      return await probeHealth(healthUrl, healthHeaders, signal, assertAuthCurrent);
    }
  };
  const healthy = await probeStartupHealth();
  assertCurrentServiceAcquisition(key, managed, signal);
  if (healthy) {
    return;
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
    if (await probeStartupHealth()) {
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
  service: Pick<ModelProviderLocalServiceConfig, "idleStopMs">,
) {
  if (managed.stopping || services.get(key) !== managed || managed.active > 0) {
    return;
  }
  if (!managed.process && !managed.localAi) {
    if (!managed.starting) {
      services.delete(key);
      syncServiceLifecycle();
    }
    return;
  }
  managed.idleStopMs = service.idleStopMs;
  if (runHolds.has(key)) {
    return;
  }
  managed.idleSince = Date.now();
  const config = readIdlePolicyConfig();
  if (retireUnpublishedLocalAi(key, managed, config)) {
    return;
  }
  syncPowerSourceWatch(config);
  armIdleStop(key, managed, config);
}

function armIdleStop(key: string, managed: ManagedLocalService, config: OpenClawConfig) {
  if (managed.idleTimer) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }
  if (managed.idleSince === undefined || localAiUnloads.has(key)) {
    return;
  }
  const unloadAfterMs =
    resolveIdleStopMs(managed, config) ?? resolveLocalModelUnloadAfterMs(config);
  if (unloadAfterMs <= 0) {
    return;
  }
  const remainingMs = managed.idleSince + unloadAfterMs - Date.now();
  if (remainingMs <= 0) {
    if (managed.localAi) {
      unloadIdleLocalAi(key, managed, managed.localAi, managed.idleSince, config);
      return;
    }
    void stopManagedService(key, managed, "idle").catch((error: unknown) => {
      log.warn("idle local model service shutdown failed", {
        error: toErrorObject(error, "Local model service shutdown failed").message,
      });
    });
    return;
  }
  armIdleCheck(key, managed, Math.min(remainingMs, IDLE_RECHECK_MS));
}

function armIdleCheck(key: string, managed: ManagedLocalService, delayMs: number) {
  managed.idleTimer = runInDetachedAsyncContext(() =>
    setTimeout(() => armIdleStop(key, managed, readIdlePolicyConfig()), delayMs),
  );
  managed.idleTimer.unref();
}

/** Asks the Windows app's router to unload an idle Local AI model; retries each minute on failure. */
function unloadIdleLocalAi(
  key: string,
  managed: ManagedLocalService,
  model: LocalAiModel,
  idleSince: number,
  config: OpenClawConfig,
) {
  const unloading = (managed.localAiRouter ?? Promise.resolve(false))
    .then(
      (router) =>
        !router ||
        unloadIdleLocalAiModel(
          config,
          model,
          managed.localAiSent?.authorization,
          Date.now() - idleSince,
          managed.unloadFailed === true,
        ),
    )
    .then((unloaded) => {
      localAiUnloads.delete(key);
      if (services.get(key) === managed) {
        if (unloaded) {
          forgetLocalAiModel(key, managed);
        } else {
          managed.unloadFailed = true;
          armIdleCheck(key, managed, IDLE_RECHECK_MS);
        }
      }
      return unloaded;
    });
  localAiUnloads.set(key, unloading);
}

/** An idle Local AI model whose provider the published config no longer routes is forgotten. */
function retireUnpublishedLocalAi(
  key: string,
  managed: ManagedLocalService,
  published: OpenClawConfig,
): boolean {
  if (
    !managed.localAi ||
    managed.idleSince === undefined ||
    resolvePublishedLocalAiRoute(published, managed.localAi)
  ) {
    return false;
  }
  forgetLocalAiModel(key, managed);
  return true;
}

function forgetLocalAiModel(key: string, managed: ManagedLocalService) {
  clearIdleTimer(managed);
  services.delete(key);
  syncServiceLifecycle();
}

// Read the provider's current idleStopMs so edits reach idle servers; unconfigured providers keep the lease value.
function resolveIdleStopMs(managed: ManagedLocalService, config: OpenClawConfig) {
  const configured = config.models?.providers?.[managed.providerId]?.localService;
  return configured ? configured.idleStopMs : managed.idleStopMs;
}

function rearmIdleServices() {
  const published = getRuntimeConfigSnapshot();
  const config = published ?? {};
  syncPowerSourceWatch(config);
  for (const [key, managed] of services) {
    // Without a published config, a Local AI model's route is unknown: leave it as it is.
    if (managed.localAi && !published) {
      continue;
    }
    if (!retireUnpublishedLocalAi(key, managed, config)) {
      armIdleStop(key, managed, config);
    }
  }
}

function readIdlePolicyConfig(): OpenClawConfig {
  return getRuntimeConfigSnapshot() ?? {};
}

function syncPowerSourceWatch(config: OpenClawConfig) {
  const follows =
    unloadAfterDependsOnPower(config) &&
    [...services.values()].some(
      (managed) =>
        managed.idleSince !== undefined && resolveIdleStopMs(managed, config) === undefined,
    );
  if (follows) {
    stopWatchingPowerSource ??= onHostPowerSourceChange(rearmIdleServices);
  } else {
    stopWatchingPowerSource?.();
    stopWatchingPowerSource = undefined;
  }
}

function installIdlePolicyWatch() {
  if (idlePolicyWatchInstalled) {
    return;
  }
  idlePolicyWatchInstalled = true;
  // A provider edit can change a Local AI model's route without a new unload time.
  let generation = getRuntimeConfigSnapshotMetadata();
  sessionChanges.subscribeFacts((change) => {
    const published = getRuntimeConfigSnapshot();
    const next = getRuntimeConfigSnapshotMetadata();
    if (!("all" in change) || !published || next === generation) {
      return;
    }
    generation = next;
    for (const managed of services.values()) {
      if (managed.localAi) {
        managed.localAiRoute = resolvePublishedLocalAiRoute(published, managed.localAi);
      }
    }
  });
  // Preparers run before publication; read the snapshot once it has published.
  registerRuntimeConfigSnapshotPreparer(() => {
    queueMicrotask(rearmIdleServices);
  });
}

function clearIdleTimer(managed: ManagedLocalService) {
  if (managed.idleTimer) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }
  if (managed.idleSince !== undefined) {
    managed.idleSince = undefined;
    syncPowerSourceWatch(readIdlePolicyConfig());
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

function isAbortForSignal(error: unknown, signal?: AbortSignal | null): boolean {
  return (
    Boolean(signal?.aborted) &&
    (error === signal?.reason || (error instanceof Error && error.name === "AbortError"))
  );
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
