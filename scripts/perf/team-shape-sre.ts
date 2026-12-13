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
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { createGatewayWsClient } from "../lib/gateway-ws-client.ts";
import type { StressRun } from "./team-shape-stress-report.ts";
import type { UsabilityMeasurements } from "./team-shape-usability-targets.ts";

type WsClient = ReturnType<typeof createGatewayWsClient>;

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

const ROOT_SAMPLE_INTERVAL_MS = 60_000;

type CallStats = {
  latenciesMs: number[];
  codes: Record<string, number>;
  messages: Record<string, number>;
};

const newStats = (): CallStats => ({ latenciesMs: [], codes: {}, messages: {} });

function recordCall(stats: CallStats, durationMs: number, code: string, message?: string) {
  stats.latenciesMs.push(durationMs);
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
  const sorted = stats.latenciesMs.toSorted((a, b) => a - b);
  const pick = (fraction: number) =>
    sorted.length ? Number(sorted[Math.ceil(sorted.length * fraction) - 1]!.toFixed(1)) : null;
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p99Ms: pick(0.99),
    maxMs: sorted.length ? Number(sorted.at(-1)!.toFixed(1)) : null,
    codes: stats.codes,
    messages: stats.messages,
  };
}

async function timedRequest(client: WsClient, method: string, params: unknown, timeoutMs: number) {
  const started = performance.now();
  try {
    const response = await client.request(method, params, timeoutMs);
    const error = isRecord(response.error) ? response.error : undefined;
    return {
      durationMs: performance.now() - started,
      code: response.ok ? "OK" : typeof error?.code === "string" ? error.code : "ERROR",
      message: typeof error?.message === "string" ? error.message : undefined,
      payload: response.payload,
    };
  } catch (cause) {
    return {
      durationMs: performance.now() - started,
      code: "TRANSPORT",
      message: cause instanceof Error ? cause.message : String(cause),
      payload: undefined,
    };
  }
}

type ConnectParams = Record<string, unknown> & { scopes?: string[] };

async function connectClient(
  createClient: () => WsClient,
  connectParams: ConnectParams,
): Promise<{ client: WsClient; scopes: string[] }> {
  const client = createClient();
  await client.waitOpen();
  const hello = await client.request("connect", connectParams, 60_000);
  if (!hello.ok) {
    client.close();
    throw new Error(`fault-mode connect refused: ${JSON.stringify(hello.error)}`);
  }
  const auth = isRecord(hello.payload) && isRecord(hello.payload.auth) ? hello.payload.auth : {};
  const scopes = Array.isArray(auth.scopes) ? auth.scopes.map(String) : [];
  return { client, scopes };
}

export type SreFaultSummary = {
  format: "openclaw-team-sre-faults-v1";
  startedAtEpochMs: number;
  stoppedAtEpochMs: number;
  storm?: RefusedCallStormOptions & {
    grantedScopes: string[];
    /** True only when every storm call was answered with a missing-scope FORBIDDEN. */
    valid: boolean;
    invalidReason?: string;
    calls: number;
    callsPerSecond: number;
    byMethod: Record<string, ReturnType<typeof summarize>>;
  };
  probes?: {
    intervalMs: number;
    byMethod: Record<string, ReturnType<typeof summarize>>;
    /** Set when a probe misbehaved; the run is then not judged. */
    failure?: string;
    rootRequests: {
      samples: Array<{ elapsedMs: number; count: number }>;
      quiesce: { afterMs: number; count: number | null } | null;
    };
  };
};

function readRootRequests(payload: unknown): number | null {
  if (!isRecord(payload) || !isRecord(payload.shutdownBudget)) {
    return null;
  }
  const work = payload.shutdownBudget.activeWork;
  return isRecord(work) && typeof work.rootRequests === "number" ? work.rootRequests : null;
}

/**
 * Starts the requested fault modes. `stop()` ends every loop, closes the extra
 * sockets and returns the summary; call it at the end of the measured window.
 */
export async function startSreFaultModes(params: {
  createClient: () => WsClient;
  connectParams: ConnectParams;
  storm?: RefusedCallStormOptions;
  probes?: { intervalMs: number; stopSessionKey: string };
  paramsFor: (method: string, connectionIndex: number) => unknown;
}) {
  const startedAtEpochMs = Date.now();
  // Loop sleeps end at stop(), so stopping never waits out a 60 s sampling pause.
  const stopController = new AbortController();
  const pause = (ms: number) =>
    delay(ms, undefined, { signal: stopController.signal }).catch(() => undefined);
  const running = () => !stopController.signal.aborted;
  const loops: Array<Promise<void>> = [];
  const clients: WsClient[] = [];
  const stormStats = new Map<string, CallStats>();
  const probeStats = new Map<string, CallStats>();
  let stormGrantedScopes: string[] = [];
  let invalidReason: string | undefined;
  let probeClient: WsClient | undefined;
  let probeFailure: string | undefined;
  const rootSamples: Array<{ elapsedMs: number; count: number }> = [];
  const sampleRoots = async (client: WsClient) => {
    const count = readRootRequests((await timedRequest(client, "status", {}, 60_000)).payload);
    if (count !== null) {
      rootSamples.push({ elapsedMs: Date.now() - startedAtEpochMs, count });
    }
    return count;
  };

  if (params.storm) {
    const storm = params.storm;
    for (const method of storm.methods) {
      stormStats.set(method, newStats());
    }
    // Connect in small batches: a connect burst is not the fault under test.
    for (let index = 0; index < storm.connections; index += 8) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(8, storm.connections - index) }, () =>
          connectClient(params.createClient, { ...params.connectParams, scopes: storm.scopes }),
        ),
      );
      for (const { client, scopes } of batch) {
        clients.push(client);
        stormGrantedScopes = scopes;
      }
    }
    if (
      stormGrantedScopes.includes("operator.read") ||
      stormGrantedScopes.includes("operator.admin")
    ) {
      invalidReason = `storm connections were granted ${stormGrantedScopes.join(",")}`;
    }
    clients.forEach((client, connectionIndex) => {
      for (const method of storm.methods) {
        loops.push(
          (async () => {
            // Spread first calls over one interval, like tabs opened at different times.
            await pause(Math.floor((connectionIndex / storm.connections) * storm.intervalMs));
            while (running()) {
              const result = await timedRequest(
                client,
                method,
                params.paramsFor(method, connectionIndex),
                60_000,
              );
              if (!running()) {
                break;
              }
              recordCall(stormStats.get(method)!, result.durationMs, result.code, result.message);
              if (
                !invalidReason &&
                (result.code !== "FORBIDDEN" || !result.message?.startsWith("missing scope:"))
              ) {
                invalidReason = `${method} answered ${result.code} ${result.message ?? ""}`.trim();
              }
              await pause(storm.intervalMs);
            }
          })(),
        );
      }
    });
  }

  if (params.probes) {
    const probes = params.probes;
    for (const method of ["health", "chat.abort"]) {
      probeStats.set(method, newStats());
    }
    probeClient = (await connectClient(params.createClient, params.connectParams)).client;
    const client = probeClient;
    // Open root requests once a minute; the first sample is the in-load floor.
    loops.push(
      (async () => {
        while (running()) {
          await sampleRoots(client);
          await pause(ROOT_SAMPLE_INTERVAL_MS);
        }
      })(),
    );
    loops.push(
      (async () => {
        while (running()) {
          const health = await timedRequest(client, "health", {}, 60_000);
          recordCall(probeStats.get("health")!, health.durationMs, health.code);
          // An exact run id that matches no run: the Stop path runs, nothing is stopped.
          const stop = await timedRequest(
            client,
            "chat.abort",
            { sessionKey: probes.stopSessionKey, runId: "sre-probe-no-such-run" },
            60_000,
          );
          if (isRecord(stop.payload) && stop.payload.aborted === true) {
            probeFailure = "Stop probe aborted a real run; the probe run id must match nothing";
            stopController.abort();
          }
          recordCall(probeStats.get("chat.abort")!, stop.durationMs, stop.code);
          await pause(probes.intervalMs);
        }
      })(),
    );
  }

  let stoppedAtEpochMs = 0;
  return {
    /** Call at the end of the measured window: ends the storm and the probe loops. */
    async stop(): Promise<void> {
      stoppedAtEpochMs = Date.now();
      stopController.abort();
      for (const client of clients) {
        client.close();
      }
      await Promise.allSettled(loops);
    },
    /**
     * Call after the workload and telemetry have stopped: waits `quiesceMs` with no
     * load, samples open roots once more, closes the probe and returns the summary.
     */
    async summarize(quiesceMs: number): Promise<SreFaultSummary> {
      let quiesce: { afterMs: number; count: number | null } | undefined;
      if (probeClient) {
        await delay(quiesceMs);
        const count = readRootRequests(
          (await timedRequest(probeClient, "status", {}, 60_000)).payload,
        );
        quiesce = { afterMs: quiesceMs, count };
        probeClient.close();
      }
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
        summary.storm = {
          ...params.storm,
          grantedScopes: stormGrantedScopes,
          valid: !invalidReason && calls > 0,
          ...(invalidReason || !calls
            ? { invalidReason: invalidReason ?? "no storm call completed" }
            : {}),
          calls,
          callsPerSecond: Number((calls / windowSeconds).toFixed(2)),
          byMethod,
        };
      }
      if (params.probes) {
        summary.probes = {
          intervalMs: params.probes.intervalMs,
          byMethod: Object.fromEntries(
            [...probeStats].map(([method, stats]) => [method, summarize(stats)]),
          ),
          ...(probeFailure ? { failure: probeFailure } : {}),
          rootRequests: { samples: rootSamples, quiesce: quiesce ?? null },
        };
      }
      return summary;
    },
  };
}

/** Maps one stress run plus its sre-faults.json onto the shared judge's measurements. */
export function usabilityMeasurementsForRun(run: StressRun): UsabilityMeasurements {
  const file = path.join(run.resultDir, "sre-faults.json");
  const faults: SreFaultSummary | undefined = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : undefined;
  const chatSend = run.rpc["chat.send"];
  const loopP99 = run.metrics.eventLoopP99Ms;
  const cpu = run.metrics.mainThreadCpuPercent;
  const probe = (method: string) => {
    const entry = faults?.probes?.byMethod[method];
    return entry?.count && entry.p99Ms !== null
      ? { p99Ms: entry.p99Ms, count: entry.count }
      : undefined;
  };
  const roots = faults?.probes?.rootRequests;
  return {
    invalidFault:
      faults?.storm && !faults.storm.valid
        ? (faults.storm.invalidReason ?? "invalid")
        : faults?.probes?.failure,
    chatSend: chatSend ? { p99Ms: chatSend.p99Ms, count: chatSend.count } : undefined,
    eventLoop:
      typeof loopP99 === "number" && typeof cpu === "number"
        ? { p99Ms: loopP99, busyPercent: cpu, scope: "main-thread CPU, whole measured window" }
        : undefined,
    health: probe("health"),
    stop: probe("chat.abort"),
    rootRequests:
      roots && roots.samples.length && typeof roots.quiesce?.count === "number"
        ? { samples: roots.samples, quiesce: roots.quiesce.count }
        : undefined,
  };
}
