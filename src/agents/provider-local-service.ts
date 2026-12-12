/** Manages optional local provider processes; request leases keep shared services alive. */
import { spawn } from "node:child_process";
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
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { toErrorObject } from "../infra/errors.js";
import {
  onHostPowerSourceChange,
  readCurrentHostPowerSource,
  type HostPowerSource,
} from "../infra/host-power.js";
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
  isSameOrigin,
  resolveLocalAiModel,
  resolvePublishedLocalAiRoute,
  unloadIdleLocalAiModel,
  unloadLocalAiModelsAtStop,
  type LocalAiModel,
  type LocalAiRoute,
  type LocalAiRouterCallResult,
} from "./llama-cpp-router.js";
import { resolveLocalModelPolicy } from "./local-model-policy.js";
import {
  captureLocalServiceOutput,
  createLocalServiceError,
  createLocalServiceLease,
  type LocalServiceDiagnostics,
} from "./provider-local-service-diagnostics.js";
import {
  forceStopLocalServiceProcess,
  hasLocalServiceProcessExited,
  isAbortForSignal,
  stopLocalServiceProcess,
  throwIfAborted,
  toAbortError,
  trackLocalServiceProcess,
  unrefLocalServiceOutput,
  waitForAbort,
  waitForSpawnResult,
  type ManagedLocalServiceProcess,
} from "./provider-local-service-process.js";
import { getModelProviderLocalServiceReconciler } from "./provider-local-service-reconcile.js";
import type {
  AcquireConfiguredProviderLocalService,
  ProviderLocalServiceLease,
  ProviderLocalServiceTarget,
} from "./provider-local-service-target.js";
import {
  buildHealthProbeHeaders,
  idleStopMsForOwner,
  localServiceKey,
  markConfiguredLocalService,
  resolveConfiguredProviderLocalServiceTarget,
  resolveHealthUrl,
} from "./provider-local-service-target.js";
import {
  setManagedProviderLocalServicesStop,
  type ManagedProviderLocalServicesStopOptions,
} from "./provider-runtime-lifecycle.js";
import { unwrapHeadersInitSentinelsForProviderEgress } from "./provider-secret-egress.js";

const log = createSubsystemLogger("provider-local-service");
export const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const PROBE_INTERVAL_MS = 250;
// Longest wait between two checks of an idle service's wall-clock unload deadline.
// Node timers stop counting while the computer sleeps on Linux, so after a wake the
// unload happens within this time.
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
  process?: ManagedLocalServiceProcess;
  processStop?: Promise<void>;
  stopping?: { promise?: Promise<void> };
  starting?: Promise<void>;
  startupAbort?: AbortController;
  /** The start's health checks are a chat-open preload's until a request joins the start. */
  startupForChatPreload?: boolean;
  active: number;
  idleTimer?: NodeJS.Timeout;
  /** Wall-clock time the last lease was released; unset while a lease is held. */
  idleSince?: number;
  /** Resolves the last owner's override against the published config for this process. */
  readIdleStopMs?: (config: OpenClawConfig) => number | undefined;
  /** Owner of the last request that ended during a hold, for the last hold's release. */
  heldIdleStopMs?: (config: OpenClawConfig) => number | undefined;
  diagnostics?: LocalServiceDiagnostics;
  localAi?: LocalAiModel;
  localAiRoute?: LocalAiRoute;
  localAiSent?: { authorization?: string };
  firstUse?: object;
  unloadFailed?: boolean;
};

export type LocalAiLease = {
  release: (refused?: boolean) => void;
  sent: (authorization?: string) => void;
};

const services = new Map<string, ManagedLocalService>();
const localAiUnloads = new Map<string, Promise<boolean>>();
/** Agent runs holding each service key; while held, finished requests start no unload time. */
const runHolds = new Map<string, number>();
let exitHandlerInstalled = false;
let idlePolicyWatchInstalled = false;
let stopWatchingPowerSource: (() => void) | undefined;

/** Bind local-service acquisition to a host-owned config snapshot. */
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

/**
 * Attach local-service startup metadata to a model without mutating the original object. The
 * service comes from the provider's config, so the model's uses follow that provider's published
 * unload time, also after an edit made since the model was resolved (idleStopMsForOwner).
 */
export function attachModelProviderLocalService<TModel extends object>(
  model: TModel,
  service: ProviderLocalServiceTarget["service"],
): TModel {
  if (!service) {
    return model;
  }
  markConfiguredLocalService(service);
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
    // Exact SDK values are public. Keep differing configured or runtime values for redaction.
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
  const localAi = resolveLocalAiModel(readIdlePolicyConfig(), model.provider, model.id);
  if (!localAi || !isSameOrigin(model.baseUrl, localAi.baseUrl)) {
    return undefined;
  }
  const authorization = headers?.get("authorization") ?? undefined;
  const { release, sent } = await leaseLocalAiModel(localAi, signal);
  return { release, dispatched: () => sent(authorization) };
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
  const managed: ManagedLocalService = counted ?? { active: 0 };
  services.set(key, managed);
  const firstUse = counted ? undefined : {};
  managed.firstUse = firstUse;
  setManagedProviderLocalServicesStop(stopManagedProviderLocalServices);
  managed.localAi = model;
  managed.localAiRoute = resolvePublishedLocalAiRoute(readIdlePolicyConfig(), model);
  managed.unloadFailed = undefined;
  clearIdleTimer(managed);
  managed.active += 1;
  let released = false;
  return {
    sent: (authorization) => {
      managed.localAiSent = { authorization };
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
      scheduleIdleStop(key, managed, noUnloadTimeOverride);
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

function noUnloadTimeOverride(): undefined {
  return undefined;
}

/**
 * Keeps a model's OpenClaw-started service loaded for an agent run, also while a tool runs
 * between two model requests; the unload time starts when the last hold is released. Each call
 * of the returned function takes a hold and returns its release; all of them keep the unload-time
 * owner found now, also a hold taken again after an approval wait and a provider edit. The last
 * release uses the owner of the last request that ended while the service was held, if any.
 * Starts nothing: the run's model requests load the model as before.
 */
export function prepareModelProviderLocalServiceHold(
  model: Pick<Model, "provider" | "baseUrl" | "id">,
): (() => () => void) | undefined {
  const service = getModelProviderLocalService(model);
  let key: string;
  let readIdleStopMs: (config: OpenClawConfig) => number | undefined;
  if (service) {
    key = localServiceKey(model.provider, service, resolveHealthUrl(service, model.baseUrl));
    readIdleStopMs = idleStopMsForOwner(
      readIdlePolicyConfig(),
      key,
      { providerId: model.provider, baseUrl: model.baseUrl },
      service,
    );
  } else {
    const localAi = resolveLocalAiModel(readIdlePolicyConfig(), model.provider, model.id);
    if (!localAi || !isSameOrigin(model.baseUrl, localAi.baseUrl)) {
      return undefined;
    }
    key = localAiKey(localAi);
    readIdleStopMs = noUnloadTimeOverride;
  }
  return () => {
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
      if (managed?.active === 0) {
        scheduleIdleStop(key, managed, managed.heldIdleStopMs ?? readIdleStopMs);
      }
    };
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
  const readIdleStopMs = idleStopMsForOwner(readIdlePolicyConfig(), key, target, service);
  installExitHandler();
  installIdlePolicyWatch();
  let current = services.get(key);
  while (current?.stopping) {
    await waitForAbort(stopManagedService(key, current, "reacquire"), signal);
    throwIfAborted(signal);
    current = services.get(key);
  }
  const managed = current ?? { active: 0 };
  services.set(key, managed);
  setManagedProviderLocalServicesStop(stopManagedProviderLocalServices);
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
    scheduleIdleStop(key, managed, readIdleStopMs);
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
      // Pending acquisitions and leases on a previous child must not block recovery.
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
        // Concurrent callers share one startup promise for the same service key.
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
      // A rejected credential releases only its own lease. It must not retire a
      // healthy shared process whose other callers still hold valid leases.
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

/** Stop all managed local services owned by this process. */
export async function stopManagedProviderLocalServices(
  options?: ManagedProviderLocalServicesStopOptions,
): Promise<void> {
  const entries = [...services];
  const published = getRuntimeConfigSnapshot();
  const generation = getRuntimeConfigSnapshotMetadata();
  const localAi = options?.unloadLocalAiModels
    ? entries.flatMap(([key, managed]) =>
        managed.localAi && managed.localAiSent
          ? [
              {
                model: managed.localAi,
                route: published
                  ? resolvePublishedLocalAiRoute(published, managed.localAi)
                  : managed.localAiRoute,
                generation,
                authorization: managed.localAiSent.authorization,
                unloading: localAiUnloads.get(key),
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

async function probeHealth(
  url: string,
  headers: HeadersInit | undefined,
  signal?: AbortSignal | null,
  assertAuthCurrent?: () => void,
  forChatPreload = false,
): Promise<boolean> {
  throwIfAborted(signal);
  // Only the actual health request may materialize retained sentinel headers.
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
      // Operator-configured health endpoints retain private-network access and
      // Fetch's 20-hop limit; the guard owns admission on every redirect. A chat-open
      // preload, which no request asked for, checks the health URL itself and nothing else.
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
    // A failed per-hop admission is terminal, never an unhealthy probe to retry.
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
    // A caller can finish probing the previous child after its replacement starts serving.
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
  // Recheck after health/restart so the last lease cannot disappear before spawn.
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
    // Leases retain this child's facts even if a later request replaces it.
    diagnostics.exit = exit;
    if (managed.process === owned && managed.idleSince !== undefined) {
      // An idle service whose process exited no longer follows the setting (armIdleStop).
      const config = readIdlePolicyConfig();
      armIdleStop(key, managed, config);
      syncPowerSourceWatch(config);
    }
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
  // The readiness budget is consumed by real health probes and sleepWithAbort
  // intervals on the monotonic clock; the deadline must live there too, or a
  // wall-clock step (NTP correction, VM resume) keeps spawning probes past the
  // configured readiness bound. Spawn/ready timestamps stay wall-clock facts.
  const deadline = monotonicNow() + readyTimeoutMs;
  for (;;) {
    if (await probeStartupHealth()) {
      diagnostics.readyAt = Date.now();
      // Retain bounded stderr without letting diagnostic pipes pin one-shot hosts.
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
  readIdleStopMs: (config: OpenClawConfig) => number | undefined,
) {
  if (managed.stopping || services.get(key) !== managed) {
    return;
  }
  if (managed.active > 0) {
    return;
  }
  if (!managed.process && !managed.localAi) {
    if (!managed.starting) {
      services.delete(key);
      setManagedProviderLocalServicesStop(
        services.size > 0 ? stopManagedProviderLocalServices : undefined,
      );
    }
    return;
  }
  if (runHolds.has(key)) {
    // The last hold's release starts the unload time with this request's owner.
    managed.heldIdleStopMs = readIdleStopMs;
    return;
  }
  // Every release restarts the full unload time.
  managed.idleSince = Date.now();
  managed.readIdleStopMs = readIdleStopMs;
  managed.heldIdleStopMs = undefined;
  const config = readIdlePolicyConfig();
  if (retireUnpublishedLocalAi(key, managed, config)) {
    return;
  }
  // Watch first: subscribing can take a new reading, which must reach the deadline chosen next.
  syncPowerSourceWatch(config);
  armIdleStop(key, managed, config);
}

/**
 * Unloads at idleSince + the unload time for the current settings and power source.
 * The deadline is wall-clock time, so time asleep counts; a wall-clock step moves it
 * too (accepted: an early unload only costs a reload). The timer only re-checks it.
 */
function armIdleStop(
  key: string,
  managed: ManagedLocalService,
  config: OpenClawConfig,
  confirmedSource?: HostPowerSource,
) {
  if (managed.idleSince === undefined || localAiUnloads.has(key)) {
    return;
  }
  // 0 never unloads; a provider's own idleStopMs replaces the global setting. Once the process
  // OpenClaw started has exited, only that idleStopMs stops what is left of its process tree, as
  // before the setting existed: no unload time of it reads the power source any more.
  const providerOverride = managed.readIdleStopMs?.(config);
  const unloadAfterMs =
    providerOverride ??
    (hasServiceProcessExited(managed)
      ? 0
      : resolveLocalModelPolicy(config, confirmedSource).unloadAfterMs);
  // Reading the power source can re-enter this function (the power listener re-arms idle
  // services) and arm a timer, so the timer is cleared only after it.
  if (managed.idleTimer) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }
  if (unloadAfterMs <= 0) {
    return;
  }
  const remainingMs = managed.idleSince + unloadAfterMs - Date.now();
  if (remainingMs <= 0) {
    if (
      confirmedSource === undefined &&
      providerOverride === undefined &&
      resolveLocalModelPolicy(config, "ac").unloadAfterMs !==
        resolveLocalModelPolicy(config, "battery").unloadAfterMs
    ) {
      // A cached or first provisional reading must not unload a model the current source keeps;
      // a lease, hold or stop meanwhile clears idleSince, which ends this check.
      void readCurrentHostPowerSource().then((source) =>
        armIdleStop(key, managed, readIdlePolicyConfig(), source),
      );
      return;
    }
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

function unloadIdleLocalAi(
  key: string,
  managed: ManagedLocalService,
  model: LocalAiModel,
  idleSince: number,
  config: OpenClawConfig,
) {
  const unloading = unloadIdleLocalAiModel(
    config,
    model,
    managed.localAiSent?.authorization,
    Date.now() - idleSince,
    managed.unloadFailed === true,
  ).then((unloaded) => {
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

function retireUnpublishedLocalAi(
  key: string,
  managed: ManagedLocalService,
  config: OpenClawConfig,
): boolean {
  if (
    !managed.localAi ||
    managed.idleSince === undefined ||
    resolvePublishedLocalAiRoute(config, managed.localAi)
  ) {
    return false;
  }
  forgetLocalAiModel(key, managed);
  return true;
}

function forgetLocalAiModel(key: string, managed: ManagedLocalService) {
  clearIdleTimer(managed);
  services.delete(key);
  setManagedProviderLocalServicesStop(
    services.size > 0 ? stopManagedProviderLocalServices : undefined,
  );
}

function rearmIdleServices(config: OpenClawConfig, includeLocalAi = true) {
  // Watch first, as at a release (scheduleIdleStop).
  syncPowerSourceWatch(config);
  for (const [key, managed] of services) {
    if (!includeLocalAi && managed.localAi) {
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

/** The process OpenClaw started has exited; processes it started may still run. */
function hasServiceProcessExited(managed: ManagedLocalService): boolean {
  return managed.process !== undefined && hasLocalServiceProcessExited(managed.process.child);
}

// Follow the power source only while an idle service's unload time depends on it.
function syncPowerSourceWatch(config: OpenClawConfig) {
  const follows =
    resolveLocalModelPolicy(config, "ac").unloadAfterMs !==
      resolveLocalModelPolicy(config, "battery").unloadAfterMs &&
    [...services.values()].some(
      (managed) =>
        managed.idleSince !== undefined &&
        !hasServiceProcessExited(managed) &&
        managed.readIdleStopMs?.(config) === undefined,
    );
  if (follows) {
    stopWatchingPowerSource ??= onHostPowerSourceChange(() =>
      rearmIdleServices(readIdlePolicyConfig()),
    );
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
  let generation = getRuntimeConfigSnapshotMetadata();
  sessionChanges.subscribeFacts((change) => {
    const published = getRuntimeConfigSnapshot();
    const next = getRuntimeConfigSnapshotMetadata();
    if (!("all" in change) || !published || next === generation) {
      return;
    }
    generation = next;
    refreshLocalAiRoutes(published);
  });
  // A new unload time also applies to services already idle, from the same release. Preparers
  // run before the publication, which can still be refused: apply the snapshot that published.
  registerRuntimeConfigSnapshotPreparer(() => {
    queueMicrotask(() => {
      const config = getRuntimeConfigSnapshot();
      rearmIdleServices(config ?? {}, config !== null);
    });
  });
}

function refreshLocalAiRoutes(config: OpenClawConfig) {
  for (const managed of services.values()) {
    if (managed.localAi) {
      managed.localAiRoute = resolvePublishedLocalAiRoute(config, managed.localAi);
    }
  }
}

/** The service stopped being idle: a lease was taken or it is stopping. */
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
      // Startup reports its error to its caller; shutdown must still join its tail.
      await starting?.catch(() => {});
      await stopManagedProcess(managed);
      if (services.get(key) === managed) {
        services.delete(key);
      }
      setManagedProviderLocalServicesStop(
        services.size > 0 ? stopManagedProviderLocalServices : undefined,
      );
    })
    .catch((error: unknown) => {
      // A failed stop ends this retirement. The next acquisition probes the
      // retained process: it reuses a healthy one, or replaces one that has
      // since exited or stopped answering. Leaving `stopping` set would make
      // every acquisition re-run the same failing stop and throw.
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
    // Restart cancellation stops its waiter, not the process-tree cleanup owner.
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
