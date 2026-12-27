/**
 * Fault modes and usability targets for the team-shape stress campaign.
 *
 * Refused-call storm: N extra operator connections that lack the scope the
 * named methods need. Each (connection, method) pair sends the call, waits for
 * its answer, sleeps `intervalMs`, and repeats until the measurement ends. This
 * is the shape of a client that retries a permanent refusal on a fixed timer.
 * The storm uses its own counters, so its refusals never count as workload
 * failures in the stress report.
 *
 * Usability probes: one extra operator connection that calls `health` and a
 * Stop (`chat.abort` with a run id that matches no run, so it never stops real
 * work) every `probeIntervalMs`, and reads open root requests from `status` at
 * the start and end of the measurement.
 *
 * Targets (scripts/perf/team-shape-usability-targets.ts) are evaluated from the
 * stress report plus the `sre-faults.json` this module writes.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHistogram, type RecordableHistogram } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import type { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import { preloadEvidenceProblem, type SrePreload } from "./team-shape-preload.ts";
import type { StressRun } from "./team-shape-stress-report.ts";
import type { UsabilityMeasurements } from "./team-shape-usability-targets.ts";

type WsClient = Pick<ReturnType<typeof createGatewayWsClient>, "request" | "waitOpen" | "close">;

export function prepareSreFixturePlugins(config: OpenClawConfig) {
  const plugins = config.plugins ?? {};
  config.plugins = {
    ...plugins,
    enabled: true,
    ...(plugins.allow?.length ? { allow: [...new Set([...plugins.allow, "workboard"])] } : {}),
    entries: {
      ...plugins.entries,
      workboard: { ...plugins.entries?.workboard, enabled: true },
    },
  };
}

export type RefusedCallStormOptions = {
  preset: string | null;
  baseConnections: number;
  multiplier: number;
  connections: number;
  methods: string[];
  intervalMs: number;
  scopes: string[];
};

/** Measured shapes. Each preset names the evidence its numbers come from. */
const REFUSED_CALL_STORM_PRESETS: Record<
  string,
  Omit<RefusedCallStormOptions, "preset" | "multiplier" | "connections"> & { source: string }
> = {
  // 27 storming connections in a 13 s log tail; one workboard.boards.list and one
  // workboard.cards.list per connection about every 2.2 s: a 2,000 ms retry timer
  // after each refusal plus request latency. Each refused for missing operator.read.
  "workboard-forbidden": {
    baseConnections: 27,
    methods: ["workboard.boards.list", "workboard.cards.list"],
    intervalMs: 2_000,
    scopes: ["operator.sessions.read"],
    source: "Control UI Workboard retry loop: 2,000 ms timer after any error, no backoff",
  },
};

// Only operations already audited for the built-in read-only scenario may be submitted.
const allowedMethods = new Set(REFUSED_CALL_STORM_PRESETS["workboard-forbidden"]!.methods);
const allowedGrants = new Set(REFUSED_CALL_STORM_PRESETS["workboard-forbidden"]!.scopes);
function requireReadOnlyObservation(methods: readonly string[], scopes: readonly string[]) {
  if (
    !methods.length ||
    new Set(methods).size !== methods.length ||
    methods.some((method) => !allowedMethods.has(method))
  ) {
    throw new Error("refused-call observation requires an audited read-only method");
  }
  if (scopes.some((scope) => !allowedGrants.has(scope))) {
    throw new Error("refused-call observation rejects unaudited requested scopes");
  }
}

const splitList = (raw: string | undefined) =>
  (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

function positiveInteger(raw: string | undefined, label: string, fallback: number) {
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

/** Resolves CLI values; returns undefined when no storm was requested. */
export function resolveRefusedCallStormOptions(values: {
  preset?: string;
  connections?: string;
  methods?: string;
  intervalMs?: string;
  scopes?: string;
  multiplier?: string;
}): RefusedCallStormOptions | undefined {
  if (!values.preset && !values.connections) {
    if (values.methods || values.intervalMs || values.scopes || values.multiplier) {
      throw new Error(
        "Refused-call storm options need --refused-call-storm-preset or -connections",
      );
    }
    return undefined;
  }
  const preset = values.preset ? REFUSED_CALL_STORM_PRESETS[values.preset] : undefined;
  if (values.preset && !preset) {
    throw new Error(
      `Unknown --refused-call-storm-preset ${values.preset}; known: ${Object.keys(REFUSED_CALL_STORM_PRESETS).join(", ")}`,
    );
  }
  const baseConnections = positiveInteger(
    values.connections,
    "--refused-call-storm-connections",
    preset?.baseConnections ?? 0,
  );
  const multiplier = positiveInteger(values.multiplier, "--refused-call-storm-multiplier", 1);
  const methods = values.methods ? splitList(values.methods) : (preset?.methods ?? []);
  const scopes = values.scopes ? splitList(values.scopes) : (preset?.scopes ?? []);
  const intervalMs = positiveInteger(
    values.intervalMs,
    "--refused-call-storm-interval-ms",
    preset?.intervalMs ?? 2_000,
  );
  if (!baseConnections || !methods.length || !scopes.length) {
    throw new Error("A refused-call storm needs connections, methods and scopes");
  }
  requireReadOnlyObservation(methods, scopes);
  requireTimerDelay(intervalMs);
  const connections = baseConnections * multiplier;
  if (connections > 2_000) {
    throw new Error("--refused-call-storm connections x multiplier must not exceed 2000");
  }
  return {
    preset: values.preset ?? null,
    baseConnections,
    multiplier,
    connections,
    methods,
    intervalMs,
    scopes,
  };
}

export const SRE_PROBE_INTERVAL_MS = 5_000;
const ROOT_SAMPLE_INTERVAL_MS = 60_000;
const MAX_RECORDED_SAMPLES = 100_000;
const MAX_TIMER_MS = 2_147_483_647;

function requireTimerDelay(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new Error("observation interval must fit a Node timer (1..2147483647 ms)");
  }
}

type CallStats = {
  latencies: RecordableHistogram;
  codes: Record<string, number>;
  messages: Record<string, number>;
};

const newStats = (): CallStats => ({
  latencies: createHistogram({ lowest: 1, highest: MAX_TIMER_MS * 1000, figures: 3 }),
  codes: Object.create(null),
  messages: Object.create(null),
});

function recordCall(stats: CallStats, durationMs: number | null, code: string, message?: string) {
  if (durationMs !== null) {
    stats.latencies.record(Math.max(1, Math.round(durationMs * 1000)));
  }
  stats.codes[code] = (stats.codes[code] ?? 0) + 1;
  // Keep at most 8 distinct messages so a varied error cannot grow the summary.
  if (
    message !== undefined &&
    (message in stats.messages || Object.keys(stats.messages).length < 8)
  ) {
    stats.messages[message] = (stats.messages[message] ?? 0) + 1;
  }
}

function summarize(stats: CallStats) {
  const { latencies } = stats;
  const milliseconds = (value: number) => Number((value / 1000).toFixed(1));
  return {
    count: latencies.count,
    p50Ms: latencies.count ? milliseconds(latencies.percentile(50)) : null,
    p99Ms: latencies.count ? milliseconds(latencies.percentile(99)) : null,
    maxMs: latencies.count ? milliseconds(latencies.max) : null,
    codes: stats.codes,
    messages: stats.messages,
  };
}

async function timedRequest(client: WsClient, method: string, params: unknown, timeoutMs: number) {
  const started = performance.now();
  try {
    const received: unknown = await client.request(method, params, timeoutMs);
    const response = isRecord(received) ? received : {};
    const error = isRecord(response.error) ? response.error : undefined;
    return {
      durationMs: performance.now() - started,
      completedAt: Date.now(),
      ok: response.ok === true,
      code:
        response.ok === true
          ? "OK"
          : response.ok !== false
            ? "INVALID_RESPONSE"
            : error?.code === "FORBIDDEN"
              ? "FORBIDDEN"
              : "ERROR",
      message:
        error?.message === "missing scope: operator.read"
          ? "missing scope: operator.read"
          : undefined,
      payload: response.payload,
    };
  } catch {
    return {
      durationMs: performance.now() - started,
      completedAt: Date.now(),
      ok: false,
      code: "TRANSPORT",
      message: undefined,
      payload: undefined,
    };
  }
}

type ConnectParams = Record<string, unknown> & { scopes?: string[] };
type Coverage = {
  first: number;
  last: number;
  completed: number;
  longestGapMs: number;
  totalWaitMs: number;
  totalRequestMs: number;
  calls: number;
  lastDurationMs: number;
};
type Participation = { connection: number; coverage: Record<string, Coverage> };
function recordCoverage(
  coverage: Record<string, Coverage>,
  method: string,
  issuedAt: number,
  result: { durationMs: number; completedAt: number },
) {
  const observed = coverage[method];
  const latestIssue = !observed || issuedAt >= observed.last;
  coverage[method] = {
    first: Math.min(observed?.first ?? issuedAt, issuedAt),
    last: Math.max(observed?.last ?? issuedAt, issuedAt),
    completed: latestIssue ? result.completedAt : observed.completed,
    calls: (observed?.calls ?? 0) + 1,
    lastDurationMs: latestIssue ? result.durationMs : observed.lastDurationMs,
    totalWaitMs: (observed?.totalWaitMs ?? 0) + (observed ? issuedAt - observed.completed : 0),
    totalRequestMs: (observed?.totalRequestMs ?? 0) + result.completedAt - issuedAt,
    longestGapMs: Math.max(
      observed?.longestGapMs ?? 0,
      observed ? issuedAt - observed.completed : 0,
    ),
  };
}
function coversWindow(span: unknown, intervalMs: number, window: { start: number; end: number }) {
  const gap = Math.min(2 * intervalMs, Math.max(1, (window.end - window.start) / 2));
  return (
    isRecord(span) &&
    isCount(span.calls) &&
    span.calls > 0 &&
    (span.calls !== 1 || span.first === span.last) &&
    nonnegativeNumber(span.lastDurationMs) &&
    isCount(span.completed) &&
    isCount(span.last) &&
    Math.abs(span.completed - span.last - span.lastDurationMs) <= 2 &&
    isCount(span.first) &&
    isCount(span.last) &&
    span.first >= window.start &&
    span.last >= span.first &&
    span.last <= window.end &&
    isCount(span.completed) &&
    span.completed >= span.last &&
    span.first - window.start <= gap &&
    window.end - span.completed <= gap &&
    isCount(span.longestGapMs) &&
    span.longestGapMs <= gap
  );
}

function coversStormWindow(
  span: unknown,
  intervalMs: number,
  window: { start: number; end: number },
) {
  if (
    !coversWindow(span, intervalMs, window) ||
    !isRecord(span) ||
    !isCount(span.calls) ||
    !isCount(span.totalWaitMs) ||
    !isCount(span.totalRequestMs) ||
    !isCount(span.completed) ||
    !isCount(span.first)
  ) {
    return false;
  }
  const requestedWait = (span.calls - 1) * intervalMs;
  return (
    span.completed - span.first === span.totalWaitMs + span.totalRequestMs &&
    span.totalWaitMs >= (span.calls - 1) * Math.max(0, intervalMs - 1) - 2 &&
    span.totalWaitMs <= requestedWait + Math.max(2 * intervalMs, requestedWait * 0.05)
  );
}

async function connectClient(
  createClient: () => WsClient,
  connectParams: ConnectParams,
  running: () => boolean,
  signal: AbortSignal,
  observeScopes?: (scopes: string[] | null) => void,
): Promise<WsClient> {
  signal.throwIfAborted();
  const client = createClient();
  const step = async <T>(operation: Promise<T>): Promise<T> => {
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new Error("SRE connection setup aborted"));
      if (signal.aborted) {
        abort();
      } else {
        signal.addEventListener("abort", abort, { once: true });
      }
    });
    try {
      return await Promise.race([operation, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  await step(client.waitOpen());
  if (!running()) {
    return client;
  }
  const hello = await step(client.request("connect", connectParams, 60_000));
  if (!hello.ok) {
    client.close();
    throw new Error("fault-mode connect refused");
  }
  const auth = isRecord(hello.payload) && isRecord(hello.payload.auth) ? hello.payload.auth : {};
  const scopes =
    Array.isArray(auth.scopes) && auth.scopes.every((s) => typeof s === "string")
      ? auth.scopes
      : null;
  observeScopes?.(scopes);
  return client;
}

export type SreFaultSummary = {
  format: "openclaw-team-sre-faults-v1";
  startedAtEpochMs: number;
  stoppedAtEpochMs: number;
  storm?: RefusedCallStormOptions & {
    window: { start: number; end: number } | null;
    grantedScopes: string[];
    participants: Participation[];
    /** True only when every storm call was answered with a missing-scope FORBIDDEN. */
    valid: boolean;
    invalidReason?: string;
    calls: number;
    setupInclusiveCallsPerSecond: number;
    byMethod: Record<string, ReturnType<typeof summarize>>;
  };
  probes?: {
    window: { start: number; end: number } | null;
    coverage: Record<string, Coverage>;
    intervalMs: number;
    byMethod: Record<string, ReturnType<typeof summarize>>;
    /** Set when a probe misbehaved; the run is then not judged. */
    failure?: string;
    rootRequests: {
      samples: Array<{ elapsedMs: number; count: number | null }>;
      completedAfterCutoff: number;
      quiesce: { afterMs: number; count: number | null } | null;
    };
  };
};

function nonnegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
  return nonnegativeNumber(value) && Number.isSafeInteger(value);
}

function isIdleStop(payload: unknown) {
  return (
    isRecord(payload) &&
    payload.ok === true &&
    payload.aborted === false &&
    Array.isArray(payload.runIds) &&
    payload.runIds.length === 0
  );
}

function readRootRequests(payload: unknown): number | null {
  if (!isRecord(payload) || !isRecord(payload.shutdownBudget)) {
    return null;
  }
  const work = payload.shutdownBudget.activeWork;
  return isRecord(work) && isCount(work.rootRequests) ? work.rootRequests : null;
}

export async function settleSreCutoff(
  operations: Record<
    "cpu" | "diagnostics" | "resources" | "telemetry" | "preload" | "recorder",
    unknown
  > & { cron?: unknown; allocation?: unknown; retained?: unknown },
): Promise<void> {
  const settled = await Promise.allSettled(Object.values(operations));
  const failures = settled.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length) {
    throw new AggregateError(failures, "Gateway cutoff requests failed");
  }
}

/**
 * Starts the requested fault modes. `stop()` ends every loop, closes the extra
 * sockets and returns the summary; call it at the end of the measured window.
 */
export async function startSreFaultModes(params: {
  createClient: () => WsClient;
  signal?: AbortSignal;
  connectParams: ConnectParams;
  storm?: RefusedCallStormOptions;
  probes?: { intervalMs: number; stopSessionKey: string };
  paramsFor: (method: string, connectionIndex: number) => unknown;
}) {
  params.signal?.throwIfAborted();
  if (params.storm) {
    requireTimerDelay(params.storm.intervalMs);
  }
  if (params.probes) {
    requireTimerDelay(params.probes.intervalMs);
  }
  const startedAtEpochMs = Date.now();
  // Loop sleeps end at stop(), so stopping never waits out a 60 s sampling pause.
  const stopController = new AbortController();
  const pause = (ms: number) =>
    delay(ms, undefined, { signal: stopController.signal }).catch((cause: unknown) => {
      if (
        !(stopController.signal.aborted && cause instanceof Error && cause.name === "AbortError")
      ) {
        throw cause;
      }
    });
  const running = () => !stopController.signal.aborted;
  const loops: Array<Promise<void>> = [];
  const clients: WsClient[] = [];
  const closedClients = new WeakSet<WsClient>();
  const closeClient = (client: WsClient) => {
    if (closedClients.has(client)) {
      return;
    }
    closedClients.add(client);
    client.close();
  };
  const setupClients = new Set<WsClient>();
  const createSetupClient = () => {
    const client = params.createClient();
    setupClients.add(client);
    return client;
  };
  const stormStats = new Map<string, CallStats>();
  const probeStats = new Map<string, CallStats>();
  let stormGrantedScopes: string[] = [];
  let invalidReason: string | undefined;
  let cutoffRequested = false;
  stopController.signal.addEventListener(
    "abort",
    () => {
      if (!cutoffRequested) {
        invalidReason ??= "replay stopped before measurement cutoff";
      }
    },
    { once: true },
  );
  const participants: Participation[] = [];
  const disposal = new AbortController();
  let disposePromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let probeClient: WsClient | undefined;
  let probeFailure: string | undefined;
  const probeStart = Promise.withResolvers<number>();
  let probeStartAt: number | undefined;
  const coverage: Record<string, Coverage> = {};
  const rootSamples: Array<{ elapsedMs: number; count: number | null }> = [];
  let rootObservationsAfterCutoff = 0;
  const readRoots = async (client: WsClient) => {
    const result = await timedRequest(client, "status", {}, 60_000);
    return result.ok ? readRootRequests(result.payload) : null;
  };
  const observeLoop = (kind: "storm" | "probe", loop: Promise<void>) => {
    loops.push(
      loop.catch(() => {
        const failure = `${kind} loop failed`;
        if (kind === "storm") {
          invalidReason ??= failure;
        } else {
          probeFailure ??= failure;
        }
        stopController.abort();
      }),
    );
  };
  const recordProbe = (
    method: "health" | "chat.abort",
    result: Awaited<ReturnType<typeof timedRequest>>,
    issuedAt: number,
  ) => {
    recordCoverage(coverage, method, issuedAt, result);
    const valid =
      result.ok &&
      (method === "chat.abort"
        ? isIdleStop(result.payload)
        : isRecord(result.payload) &&
          result.payload.ok === true &&
          isCount(result.payload.ts) &&
          result.payload.ts > 0 &&
          nonnegativeNumber(result.payload.durationMs));
    const code =
      !result.ok && result.code === "TRANSPORT" && disposal.signal.aborted
        ? "HARNESS_CANCELLED"
        : !result.ok
          ? `RPC_${result.code}`
          : !valid
            ? method === "chat.abort"
              ? "NOT_IDLE"
              : "INVALID_HEALTH"
            : method === "chat.abort"
              ? "IDLE"
              : "OK";
    recordCall(probeStats.get(method)!, valid ? result.durationMs : null, code);
    if (!valid && (result.ok || result.code === "INVALID_RESPONSE")) {
      probeFailure ??= `${method} probe: ${code}`;
      if (method === "chat.abort" && result.ok) {
        stopController.abort();
      }
    }
  };

  const onOwnerAbort = () => {
    disposal.abort();
    stopController.abort();
    probeStart.resolve(Date.now());
    for (const client of [...setupClients, ...clients]) {
      closeClient(client);
    }
    if (probeClient) {
      closeClient(probeClient);
    }
  };
  stopController.signal.addEventListener(
    "abort",
    () => {
      for (const client of setupClients) {
        closeClient(client);
      }
    },
    { once: true },
  );
  params.signal?.addEventListener("abort", onOwnerAbort, { once: true });
  try {
    params.signal?.throwIfAborted();
    if (params.storm) {
      const storm = params.storm;
      requireReadOnlyObservation(storm.methods, storm.scopes);
      for (const method of storm.methods) {
        stormStats.set(method, newStats());
      }
      const observeScopes = (scopes: string[] | null) => {
        if (
          !scopes ||
          scopes.some((scope) => !allowedGrants.has(scope) || !storm.scopes.includes(scope)) ||
          storm.scopes.some((scope) => !scopes.includes(scope))
        ) {
          invalidReason ??= "unverified or unexpected connection privileges";
          stopController.abort();
        } else if (running()) {
          stormGrantedScopes = scopes;
        }
      };
      // Connect in small batches: a connect burst is not the fault under test.
      for (let index = 0; index < storm.connections && running(); index += 8) {
        const pending = Array.from({ length: Math.min(8, storm.connections - index) }, () =>
          connectClient(
            createSetupClient,
            { ...params.connectParams, scopes: storm.scopes },
            running,
            stopController.signal,
            observeScopes,
          ),
        );
        try {
          clients.push(...(await Promise.all(pending)));
        } catch (error) {
          const observedGrantMismatch =
            invalidReason === "unverified or unexpected connection privileges";
          stopController.abort();
          await Promise.allSettled(pending);
          if (!observedGrantMismatch || params.signal?.aborted) {
            throw error;
          }
        }
      }
      clients.forEach((client, connectionIndex) => {
        const participant: Participation = { connection: connectionIndex, coverage: {} };
        participants.push(participant);
        for (const method of storm.methods) {
          observeLoop(
            "storm",
            (async () => {
              await probeStart.promise;
              // Spread first calls over one interval, like tabs opened at different times.
              await pause(Math.floor((connectionIndex / storm.connections) * storm.intervalMs));
              while (running()) {
                const issuedAt = Date.now();
                const result = await timedRequest(
                  client,
                  method,
                  params.paramsFor(method, connectionIndex),
                  60_000,
                );
                if (!running() && result.code === "TRANSPORT") {
                  recordCall(stormStats.get(method)!, null, "CUTOFF");
                  invalidReason ??= "request unresolved at measurement cutoff";
                  break;
                }
                recordCoverage(participant.coverage, method, issuedAt, result);
                recordCall(stormStats.get(method)!, result.durationMs, result.code, result.message);
                if (
                  !invalidReason &&
                  (result.ok ||
                    result.code !== "FORBIDDEN" ||
                    result.message !== "missing scope: operator.read")
                ) {
                  invalidReason = "unexpected response to a measured request";
                  stopController.abort();
                }
                if (running()) {
                  await pause(storm.intervalMs);
                }
              }
            })(),
          );
        }
      });
    }

    if (params.probes && running()) {
      const probes = params.probes;
      for (const method of ["health", "chat.abort"]) {
        probeStats.set(method, newStats());
      }
      const requiredScopes = ["operator.read", "operator.admin"];
      probeClient = await connectClient(
        createSetupClient,
        { ...params.connectParams, scopes: requiredScopes },
        running,
        stopController.signal,
        (granted) => {
          if (!granted || requiredScopes.some((scope) => !granted.includes(scope))) {
            throw new Error("SRE probe connection lacks required grants");
          }
        },
      );
      const client = probeClient;
      // Open root requests once a minute; the first sample is the in-load floor.
      observeLoop(
        "probe",
        (async () => {
          const from = await probeStart.promise;
          while (running()) {
            const count = await readRoots(client);
            if (running()) {
              if (rootSamples.length >= MAX_RECORDED_SAMPLES) {
                throw new Error("observation sample budget exhausted");
              }
              rootSamples.push({ elapsedMs: Date.now() - from, count });
            } else {
              rootObservationsAfterCutoff++;
            }
            if (running()) {
              await pause(ROOT_SAMPLE_INTERVAL_MS);
            }
          }
        })(),
      );
      for (const method of ["health", "chat.abort"] as const) {
        observeLoop(
          "probe",
          (async () => {
            await probeStart.promise;
            while (running()) {
              const issuedAt = Date.now();
              const result = await timedRequest(
                client,
                method,
                method === "health"
                  ? {}
                  : { sessionKey: probes.stopSessionKey, runId: "sre-probe-no-such-run" },
                60_000,
              );
              recordProbe(method, result, issuedAt);
              if (running()) {
                await pause(probes.intervalMs);
              }
            }
          })(),
        );
      }
    }
    params.signal?.throwIfAborted();
  } catch (error) {
    stopController.abort();
    probeStart.resolve(Date.now());
    for (const client of setupClients) {
      closeClient(client);
    }
    await Promise.all(loops);
    params.signal?.removeEventListener("abort", onOwnerAbort);
    throw error;
  }
  setupClients.clear();
  let stoppedAtEpochMs = 0;
  function snapshot(quiesce?: { afterMs: number; count: number | null }): SreFaultSummary {
    const windowSeconds = Math.max(1, (stoppedAtEpochMs - startedAtEpochMs) / 1000);
    const summary: SreFaultSummary = {
      format: "openclaw-team-sre-faults-v1",
      startedAtEpochMs,
      stoppedAtEpochMs,
    };
    if (params.storm) {
      const byMethod = Object.fromEntries(
        [...stormStats].map(([method, stats]) => [method, summarize(stats)]),
      );
      const calls = Object.values(byMethod).reduce((sum, entry) => sum + entry.count, 0);
      const missing = params.storm.methods.find((method) => !byMethod[method]?.count);
      const window =
        probeStartAt === undefined ? null : { start: probeStartAt, end: stoppedAtEpochMs };
      const covered =
        window &&
        window.end > window.start &&
        participants.length === params.storm.connections &&
        participants.every((participant) =>
          params.storm!.methods.every((method) =>
            coversStormWindow(participant.coverage[method], params.storm!.intervalMs, window),
          ),
        );
      const failure =
        invalidReason ??
        (!covered ? "storm observations do not cover measurement window" : undefined) ??
        (missing ? "missing completed method evidence" : undefined);
      summary.storm = {
        ...params.storm,
        window: probeStartAt === undefined ? null : { start: probeStartAt, end: stoppedAtEpochMs },
        grantedScopes: stormGrantedScopes,
        participants,
        valid: !failure,
        ...(failure ? { invalidReason: failure } : {}),
        calls,
        setupInclusiveCallsPerSecond: Number((calls / windowSeconds).toFixed(2)),
        byMethod,
      };
    }
    if (params.probes) {
      summary.probes = {
        window: probeStartAt === undefined ? null : { start: probeStartAt, end: stoppedAtEpochMs },
        coverage,
        intervalMs: params.probes.intervalMs,
        byMethod: Object.fromEntries(
          [...probeStats].map(([method, stats]) => [method, summarize(stats)]),
        ),
        ...((probeFailure ?? invalidReason) ? { failure: probeFailure ?? invalidReason } : {}),
        rootRequests: {
          samples: rootSamples,
          completedAfterCutoff: rootObservationsAfterCutoff,
          quiesce: quiesce ?? null,
        },
      };
    }
    return structuredClone(summary);
  }
  return {
    snapshot: () => snapshot(),
    setupInvalid: invalidReason,
    beginMeasurementWindow(start: number) {
      if (probeStartAt !== undefined || stoppedAtEpochMs) {
        throw new Error("probe window already decided");
      }
      probeStartAt = start;
      probeStart.resolve(start);
    },
    /** Call at the end of the measured window: ends the storm and the probe loops. */
    stop(end = Date.now(), options: { complete?: boolean } = {}): Promise<void> {
      if (!stopPromise && options.complete === false) {
        invalidReason ??= "workload interrupted before completion";
        probeFailure ??= "workload interrupted before completion";
      }
      return (stopPromise ??= (async () => {
        stoppedAtEpochMs = end;
        cutoffRequested = true;
        stopController.abort();
        probeStart.resolve(end);
        await Promise.all(loops);
      })());
    },
    closeStormClients() {
      for (const client of clients) {
        closeClient(client);
      }
    },
    dispose(): Promise<void> {
      return (disposePromise ??= (async () => {
        disposal.abort();
        stopController.abort();
        probeStart.resolve(Date.now());
        for (const client of clients) {
          closeClient(client);
        }
        if (probeClient) {
          closeClient(probeClient);
        }
        await Promise.all(loops);
        params.signal?.removeEventListener("abort", onOwnerAbort);
      })());
    },
    /**
     * Call after the workload and telemetry have stopped: waits `quiesceMs` with no
     * load, samples open roots once more, closes the probe and returns the summary.
     */
    async summarize(quiesceMs: number): Promise<SreFaultSummary> {
      let quiesce: { afterMs: number; count: number | null } | undefined;
      if (probeClient) {
        if (!invalidReason && !probeFailure && !disposal.signal.aborted) {
          try {
            await delay(quiesceMs, undefined, { signal: disposal.signal });
            const count = await readRoots(probeClient);
            if (!disposal.signal.aborted) {
              quiesce = { afterMs: quiesceMs, count };
            }
          } catch (error) {
            if (!disposal.signal.aborted) {
              throw error;
            }
          }
        }
        closeClient(probeClient);
      }
      return snapshot(quiesce);
    },
  };
}

function measuredLatency(entry: unknown, code: string) {
  if (
    !isRecord(entry) ||
    !isCount(entry.count) ||
    entry.count === 0 ||
    !nonnegativeNumber(entry.p99Ms) ||
    !isRecord(entry.codes) ||
    Object.keys(entry.codes).length !== 1 ||
    entry.codes[code] !== entry.count
  ) {
    return undefined;
  }
  return { p99Ms: entry.p99Ms, count: entry.count };
}

function probeOutcome(entry: unknown, successCode: "OK" | "IDLE") {
  if (
    !isRecord(entry) ||
    !isCount(entry.count) ||
    !isRecord(entry.codes) ||
    (entry.codes[successCode] ?? 0) !== entry.count ||
    (entry.count === 0 ? entry.p99Ms !== null : !nonnegativeNumber(entry.p99Ms))
  ) {
    return undefined;
  }
  const failures: string[] = [];
  let calls = 0;
  let cancelled = false;
  let invalid = false;
  for (const [code, count] of Object.entries(entry.codes)) {
    if (!isCount(count)) {
      return undefined;
    }
    calls += count;
    if (code === "HARNESS_CANCELLED" && count > 0) {
      cancelled = true;
    } else if (["RPC_ERROR", "RPC_TRANSPORT", "RPC_FORBIDDEN"].includes(code) && count > 0) {
      failures.push(code);
    } else if (code !== successCode && count > 0) {
      invalid = true;
    }
  }
  if (!isCount(calls) || calls === 0) {
    return undefined;
  }
  return {
    calls,
    failures,
    cancelled,
    invalid,
    latency:
      !failures.length &&
      !cancelled &&
      !invalid &&
      entry.count > 0 &&
      nonnegativeNumber(entry.p99Ms)
        ? { count: entry.count, p99Ms: entry.p99Ms }
        : undefined,
  };
}

export function stormEvidenceProblem(
  storm: unknown,
  requested: RefusedCallStormOptions | undefined,
  window: StressRun["workloadWindow"],
): string | undefined {
  if (!isRecord(storm) || storm.valid !== true) {
    return "missing or invalid storm evidence";
  }
  if (!requested) {
    return "unexpected storm evidence";
  }
  for (const key of [
    "preset",
    "baseConnections",
    "multiplier",
    "connections",
    "intervalMs",
    "methods",
    "scopes",
  ] as const) {
    if (JSON.stringify(storm[key]) !== JSON.stringify(requested[key])) {
      return "storm evidence does not match requested specification";
    }
  }
  if (
    !window ||
    !isCount(window.start) ||
    !isCount(window.end) ||
    window.end <= window.start ||
    !isRecord(storm.window) ||
    storm.window.start !== window.start ||
    storm.window.end !== window.end
  ) {
    return "storm evidence does not match workload window";
  }
  const { byMethod, grantedScopes, participants } = storm;
  if (
    !isRecord(byMethod) ||
    Object.keys(byMethod).length !== requested.methods.length ||
    !Array.isArray(grantedScopes) ||
    grantedScopes.some((scope) => typeof scope !== "string" || !requested.scopes.includes(scope)) ||
    requested.scopes.some((scope) => !grantedScopes.includes(scope)) ||
    !Array.isArray(participants) ||
    participants.length !== requested.connections
  ) {
    return "malformed storm evidence";
  }
  const totals: Record<string, number> = Object.fromEntries(
    requested.methods.map((method) => [method, 0]),
  );
  for (const [index, participant] of participants.entries()) {
    if (
      !isRecord(participant) ||
      participant.connection !== index ||
      !isRecord(participant.coverage) ||
      Object.keys(participant.coverage).length !== requested.methods.length
    ) {
      return "missing per-connection participation";
    }
    for (const method of requested.methods) {
      const span = participant.coverage[method];
      if (
        !coversStormWindow(span, requested.intervalMs, window) ||
        !isRecord(span) ||
        !isCount(span.calls) ||
        !isCount(span.first) ||
        !isCount(span.last) ||
        span.last - span.first < (span.calls - 1) * Math.max(0, requested.intervalMs - 1) - 2
      ) {
        return "storm observations do not cover measurement window";
      }
      totals[method]! += span.calls;
    }
  }
  let total = 0;
  for (const method of requested.methods) {
    const entry = byMethod[method];
    const latency = measuredLatency(entry, "FORBIDDEN");
    if (
      !latency ||
      !isRecord(entry) ||
      !isRecord(entry.messages) ||
      latency.count !== totals[method] ||
      Object.keys(entry.messages).length !== 1 ||
      entry.messages["missing scope: operator.read"] !== latency.count
    ) {
      return "incomplete storm refusal evidence";
    }
    if (latency.count === 1) {
      const only = participants[0];
      const span = isRecord(only) && isRecord(only.coverage) ? only.coverage[method] : undefined;
      if (
        !isRecord(span) ||
        !nonnegativeNumber(span.lastDurationMs) ||
        Math.abs(span.lastDurationMs - latency.p99Ms) > Math.max(0.2, span.lastDurationMs * 0.002)
      ) {
        return "inconsistent single-call latency evidence";
      }
    }
    total += latency.count;
  }
  return storm.calls === total ? undefined : "inconsistent storm call count";
}

export function probeEvidenceProblem(
  probes: unknown,
  window: StressRun["workloadWindow"],
  expectedIntervalMs = SRE_PROBE_INTERVAL_MS,
): string | undefined {
  if (
    !window ||
    !isCount(window.start) ||
    !isCount(window.end) ||
    window.end <= window.start ||
    !isRecord(probes) ||
    !isRecord(probes.window) ||
    probes.window.start !== window.start ||
    probes.window.end !== window.end ||
    !isRecord(probes.coverage) ||
    !isRecord(probes.byMethod) ||
    !isCount(probes.intervalMs) ||
    probes.intervalMs !== expectedIntervalMs
  ) {
    return "probe evidence does not match the workload window";
  }
  if (probes.failure !== undefined) {
    return "requested probe workload ended early or was invalid";
  }
  for (const method of ["health", "chat.abort"]) {
    const span = probes.coverage[method];
    const outcome = probeOutcome(probes.byMethod[method], method === "health" ? "OK" : "IDLE");
    if (
      !isRecord(span) ||
      !coversWindow(span, expectedIntervalMs, window) ||
      !outcome ||
      outcome.invalid ||
      outcome.cancelled ||
      outcome.calls !== span.calls ||
      !isCount(span.first) ||
      !isCount(span.last) ||
      !isCount(span.calls) ||
      span.last - span.first < (span.calls - 1) * Math.max(0, expectedIntervalMs - 1) - 2
    ) {
      return "requested probes do not cover the workload window";
    }
  }
  return undefined;
}

function measuredRoots(roots: unknown, windowMs: number): UsabilityMeasurements["rootRequests"] {
  if (!isRecord(roots) || !Array.isArray(roots.samples) || !roots.samples.length) {
    return undefined;
  }
  const quiesce =
    isRecord(roots.quiesce) &&
    nonnegativeNumber(roots.quiesce.afterMs) &&
    roots.quiesce.afterMs >= ROOT_SAMPLE_INTERVAL_MS &&
    isCount(roots.quiesce.count)
      ? roots.quiesce.count
      : undefined;
  const quietEvidence = quiesce === undefined ? {} : { quiesce };
  const first = roots.samples[0];
  const quietOnly =
    isRecord(first) &&
    nonnegativeNumber(first.elapsedMs) &&
    first.elapsedMs <= Math.min(windowMs, ROOT_SAMPLE_INTERVAL_MS) &&
    isCount(first.count)
      ? {
          samples: [{ elapsedMs: first.elapsedMs, count: first.count }],
          ...quietEvidence,
        }
      : undefined;
  const samples: Array<{ elapsedMs: number; count: number }> = [];
  for (const sample of roots.samples) {
    if (
      !isRecord(sample) ||
      !nonnegativeNumber(sample.elapsedMs) ||
      sample.elapsedMs > windowMs ||
      !isCount(sample.count) ||
      (samples.length > 0 && sample.elapsedMs <= samples[samples.length - 1]!.elapsedMs)
    ) {
      return quietOnly;
    }
    samples.push({ elapsedMs: sample.elapsedMs, count: sample.count });
  }
  // One sampling interval plus one request timeout bounds a credible gap.
  const maxGap = 2 * ROOT_SAMPLE_INTERVAL_MS;
  if (
    samples[0]!.elapsedMs > ROOT_SAMPLE_INTERVAL_MS ||
    windowMs - samples.at(-1)!.elapsedMs > maxGap ||
    samples.some((s, i) => i > 0 && s.elapsedMs - samples[i - 1]!.elapsedMs > maxGap)
  ) {
    return quietOnly;
  }
  return { samples, ...quietEvidence };
}

/** Maps one stress run plus its sre-faults.json onto the shared judge's measurements. */
export function usabilityMeasurementsForRun(
  run: StressRun,
  requested: { storm?: RefusedCallStormOptions; preload?: SrePreload } = {},
): UsabilityMeasurements {
  const problems: string[] = [];
  if (run.mode !== "timing") {
    problems.push("profiled measurement cannot anchor timing verdicts");
  }
  let faults: unknown;
  try {
    faults = JSON.parse(readFileSync(path.join(run.resultDir, "sre-faults.json"), "utf8"));
  } catch {
    problems.push("missing, unreadable or malformed sre-faults.json");
  }
  const preloadProblem = preloadEvidenceProblem(run, requested.preload, true);
  if (preloadProblem) {
    problems.push(preloadProblem);
  }
  const summary =
    isRecord(faults) &&
    faults.format === "openclaw-team-sre-faults-v1" &&
    isCount(faults.startedAtEpochMs) &&
    isCount(faults.stoppedAtEpochMs) &&
    faults.stoppedAtEpochMs >= faults.startedAtEpochMs
      ? { data: faults, windowMs: faults.stoppedAtEpochMs - faults.startedAtEpochMs }
      : undefined;
  if (!summary && faults !== undefined) {
    problems.push("invalid SRE summary format or measurement window");
  }
  if (requested.storm || summary?.data.storm !== undefined) {
    const problem = stormEvidenceProblem(summary?.data.storm, requested.storm, run.workloadWindow);
    if (problem) {
      problems.push(problem);
    }
  }
  const probes = summary?.data.probes;
  const observedWindow = isRecord(probes) && isRecord(probes.window) ? probes.window : undefined;
  const window = run.workloadWindow;
  const bound =
    window &&
    isCount(window.start) &&
    isCount(window.end) &&
    window.end > window.start &&
    observedWindow?.start === window.start &&
    observedWindow.end === window.end;
  if (!bound) {
    problems.push("probe evidence does not match the workload window");
  }
  const probeProblem = probeEvidenceProblem(probes, window);
  if (probeProblem) {
    problems.push(probeProblem);
  }
  const spansWindow = (method: string) =>
    bound &&
    isRecord(probes) &&
    isRecord(probes.coverage) &&
    isCount(probes.intervalMs) &&
    probes.intervalMs === SRE_PROBE_INTERVAL_MS &&
    coversWindow(probes.coverage[method], SRE_PROBE_INTERVAL_MS, window);
  const observedInWindow = (method: string) => {
    const span =
      isRecord(probes) && isRecord(probes.coverage) ? probes.coverage[method] : undefined;
    return (
      bound &&
      isRecord(span) &&
      isCount(span.first) &&
      span.first >= window.start &&
      span.first <= window.end &&
      isCount(span.last) &&
      span.last >= span.first &&
      span.last <= window.end &&
      isCount(span.calls) &&
      span.calls > 0
    );
  };
  const probeMethods: Record<string, unknown> =
    isRecord(probes) && isRecord(probes.byMethod) ? probes.byMethod : {};
  const healthOutcome = probeOutcome(probeMethods.health, "OK");
  const stopOutcome = probeOutcome(probeMethods["chat.abort"], "IDLE");
  const health = spansWindow("health") ? healthOutcome?.latency : undefined;
  const stop = spansWindow("chat.abort") ? stopOutcome?.latency : undefined;
  const healthErrors = observedInWindow("health") ? (healthOutcome?.failures ?? []) : [];
  const stopErrors = observedInWindow("chat.abort") ? (stopOutcome?.failures ?? []) : [];
  if (!healthOutcome || !stopOutcome || healthOutcome.invalid || stopOutcome.invalid) {
    problems.push("missing or malformed health or idle Stop evidence");
  }
  const rootRequests =
    bound && isRecord(probes)
      ? measuredRoots(probes.rootRequests, window.end - window.start)
      : undefined;

  const chatSend = run.rpc?.["chat.send"];
  const loopP99 = run.metrics?.eventLoopP99Ms;
  const cpu = run.metrics?.mainThreadCpuPercent;
  const chatLatency =
    chatSend && isCount(chatSend.count) && chatSend.count > 0 && nonnegativeNumber(chatSend.p99Ms)
      ? { p99Ms: chatSend.p99Ms, count: chatSend.count }
      : undefined;
  const eventLoop =
    nonnegativeNumber(loopP99) || nonnegativeNumber(cpu)
      ? {
          ...(nonnegativeNumber(loopP99) ? { p99Ms: loopP99 } : {}),
          ...(nonnegativeNumber(cpu) ? { busyPercent: cpu } : {}),
          scope: "main-thread CPU, whole measured window",
        }
      : undefined;
  if ((chatSend && !chatLatency) || !eventLoop) {
    problems.push("invalid chat.send or missing event-loop measurement");
  }
  return {
    invalidFault: problems.length ? problems.join("; ") : undefined,
    chatSend: chatLatency,
    eventLoop,
    health,
    ...(healthErrors.length ? { healthUnavailable: true } : {}),
    stop,
    ...(stopErrors.length ? { stopUnavailable: true } : {}),
    rootRequests,
  };
}
