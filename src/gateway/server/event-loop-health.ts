import { open, readFile } from "node:fs/promises";
import { cpus, type CpuInfo } from "node:os";
import { monitorEventLoopDelay, performance, type ELDHistogram } from "node:perf_hooks";
import { isMainThread, Worker } from "node:worker_threads";
import type { Static } from "typebox";
import type { SchemaContract } from "../../../packages/gateway-protocol/src/schema-contract.js";
import type { GatewayEventLoopHealthSchema } from "../../../packages/gateway-protocol/src/schema/runtime-vitals.js";
import {
  hasInternalDiagnosticEventInterest,
  onInternalDiagnosticEventInterest,
} from "../../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  emitInternalDiagnosticEvent,
} from "../../infra/diagnostic-events.js";
import { runWithDiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import type { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import { createMainThreadStallMonitor } from "../../infra/main-thread-stall.js";
import { getTrackedWorkerCpuSources } from "../../infra/worker-cpu.js";
import { roundDiagnosticMetric as roundMetric } from "../../logging/diagnostic-metric.js";
import { createStallFlightRecorder } from "../../logging/diagnostic-stall-flight-recorder.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";

const EVENT_LOOP_MONITOR_RESOLUTION_MS = 20;
const EVENT_LOOP_DELAY_WARN_MS = 1_000;
const EVENT_LOOP_UTILIZATION_WARN = 0.95;
const CPU_CORE_RATIO_WARN = 0.9;
const PERSISTENT_DEGRADATION_WARN_AFTER_MS = 60_000;
// Load counters can spike during frequent short async wakeups; delay is the blocking signal.
const LOAD_DEGRADATION_DELAY_COEVIDENCE_MS = 25;
const SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS = 1_000;
const IDLE_SAMPLE_INTERVAL_MS = 10_000;
// Host IO and native worker reads must not delay event-loop sampling.
const CPU_SAMPLE_BUDGET_MS = 100;
const CPU_USAGE_ORIGIN = { user: 0, system: 0 };
const HOST_CPU_TIME_KEYS = ["user", "nice", "sys", "idle", "irq"] as const;
// Keep aggregate reads bounded without allocating per-core metadata.
const HOST_CPU_STAT_BUFFER_BYTES = 256;
type HostCpuTimes = { count: number; cpus: Pick<CpuInfo, "times">[] };
const log = createSubsystemLogger("gateway/event-loop");

type EventLoopUtilization = ReturnType<typeof performance.eventLoopUtilization>;

export type GatewayEventLoopHealth = SchemaContract<Static<typeof GatewayEventLoopHealthSchema>> & {
  degradedSinceMs: number | null;
};

type GatewayEventLoopHealthReason = GatewayEventLoopHealth["reasons"][number];

function nanosecondsToMilliseconds(value: number): number {
  return roundMetric(value / 1_000_000, 1);
}

function readMainThreadCpuUsage(): NodeJS.CpuUsage | undefined {
  try {
    const usage =
      isMainThread && typeof process.threadCpuUsage === "function"
        ? process.threadCpuUsage()
        : undefined;
    return isValidCpuUsage(usage) ? usage : undefined;
  } catch {
    return undefined;
  }
}

function cpuUsageDelta(
  current: NodeJS.CpuUsage | undefined,
  previous: NodeJS.CpuUsage | undefined,
): number | undefined {
  if (!current || !previous) {
    return undefined;
  }
  const user = current.user - previous.user;
  const system = current.system - previous.system;
  return Number.isFinite(user + system) && user >= 0 && system >= 0 ? user + system : undefined;
}

function isValidCpuUsage(usage: NodeJS.CpuUsage | undefined): usage is NodeJS.CpuUsage {
  return cpuUsageDelta(usage, CPU_USAGE_ORIGIN) !== undefined;
}

async function readHostCpuTimes(buffer: Buffer): Promise<HostCpuTimes | undefined> {
  try {
    if (process.platform === "linux") {
      const fd = await open("/proc/stat", "r");
      let bytes: number;
      try {
        ({ bytesRead: bytes } = await fd.read(buffer, 0, buffer.length, 0));
      } finally {
        await fd.close();
      }
      const lineEnd = buffer.indexOf(10);
      if (lineEnd < 0 || lineEnd >= bytes) {
        return undefined;
      }
      const fields = buffer.toString("ascii", 0, lineEnd).split(/\s+/);
      if (fields[0] !== "cpu" || fields.length < 7) {
        return undefined;
      }
      // Match libuv: exclude iowait, softirq and steal; guest is already in
      // user/nice. USER_HZ vs milliseconds cancels in the utilization ratio.
      const times = {
        user: Number(fields[1]),
        nice: Number(fields[2]),
        sys: Number(fields[3]),
        idle: Number(fields[4]),
        irq: Number(fields[6]),
      };
      if (HOST_CPU_TIME_KEYS.some((key) => !Number.isFinite(times[key]) || times[key] < 0)) {
        return undefined;
      }
      // availableParallelism reports affinity, not host CPUs. Read the online
      // topology each time so hotplug still invalidates the sampling window.
      let count = 0;
      for (const range of (await readFile("/sys/devices/system/cpu/online", "utf8"))
        .trim()
        .split(",")) {
        const [first, last = first] = range.split("-").map(Number);
        count += last! - first! + 1;
      }
      return count > 0 ? { count, cpus: [{ times }] } : undefined;
    }
    const times = cpus();
    return times.length ? { count: times.length, cpus: times } : undefined;
  } catch {
    return undefined;
  }
}

function hostCpuUtilization(
  current: HostCpuTimes | undefined,
  previous: HostCpuTimes | undefined,
): number | undefined {
  if (!current || !previous || current.count !== previous.count) {
    return undefined;
  }
  let total = 0;
  let idle = 0;
  for (let index = 0; index < current.cpus.length; index++) {
    const cpu = current.cpus[index]!.times;
    const before = previous.cpus[index]!.times;
    for (const key of HOST_CPU_TIME_KEYS) {
      const delta = cpu[key] - before[key];
      if (delta < 0) {
        return undefined;
      }
      total += delta;
      if (key === "idle") {
        idle += delta;
      }
    }
  }
  return total > 0 && Number.isFinite(total) ? roundMetric((total - idle) / total) : undefined;
}

function classifyGatewayEventLoopHealthReasons(
  metrics: Pick<
    GatewayEventLoopHealth,
    "intervalMs" | "delayP99Ms" | "delayMaxMs" | "utilization" | "cpuCoreRatio"
  >,
): GatewayEventLoopHealthReason[] {
  const reasons: GatewayEventLoopHealthReason[] = [];

  if (
    metrics.delayP99Ms >= EVENT_LOOP_DELAY_WARN_MS ||
    metrics.delayMaxMs >= EVENT_LOOP_DELAY_WARN_MS
  ) {
    reasons.push("event_loop_delay");
  }

  if (metrics.intervalMs < SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS) {
    return reasons;
  }

  const hasDelayCoEvidence =
    metrics.delayP99Ms >= LOAD_DEGRADATION_DELAY_COEVIDENCE_MS ||
    metrics.delayMaxMs >= LOAD_DEGRADATION_DELAY_COEVIDENCE_MS;
  if (!hasDelayCoEvidence) {
    return reasons;
  }

  if (metrics.utilization >= EVENT_LOOP_UTILIZATION_WARN) {
    reasons.push("event_loop_utilization");
  }
  if (metrics.cpuCoreRatio >= CPU_CORE_RATIO_WARN) {
    reasons.push("cpu");
  }

  return reasons;
}

export function createGatewayEventLoopHealthMonitor(deps: {
  scheduler: GatewayScheduler;
  isIdle?: () => boolean;
}): {
  snapshot: () => GatewayEventLoopHealth | undefined;
  persistentDegradationSnapshot: () => GatewayEventLoopHealth | undefined;
  reset: () => void;
  stop: () => void;
} {
  const { scheduler } = deps;
  const nowMs = performance.now.bind(performance);
  const readCpuUsage = process.cpuUsage.bind(process);
  const readEventLoopUtilization = performance.eventLoopUtilization.bind(performance);
  const flightRecorder = createStallFlightRecorder((message) => log.warn(message));
  const stalls = createMainThreadStallMonitor(nowMs);
  let histogram: ELDHistogram | null = null;
  let histogramEnabled = true;
  let sampleDueAt = 0;
  let lastWallAt = nowMs();
  let lastCpuUsage = readCpuUsage();
  let lastMainThreadCpuUsage = readMainThreadCpuUsage();
  const hostCpuBuffer = Buffer.alloc(HOST_CPU_STAT_BUFFER_BYTES);
  let lastHostCpuWindow: { at: number; times: HostCpuTimes } | undefined;
  let hostCpuSamplePending = false;
  let cancelHostCpuSample: (() => void) | undefined;
  let lastEventLoopUtilization: EventLoopUtilization = readEventLoopUtilization();
  let lastSnapshot: GatewayEventLoopHealth | undefined;
  let firstDegradedAtMs: number | null = null;
  type WorkerCpuWindow = {
    at: number;
    revision: number;
    usage: NodeJS.CpuUsage[];
  };
  let lastWorkerCpuWindow: WorkerCpuWindow | undefined;
  let cancelWorkerCpuSample: (() => void) | undefined;

  const captureHostCpu = (at: number, health?: GatewayEventLoopHealth) => {
    cancelHostCpuSample?.();
    const previous = lastHostCpuWindow;
    lastHostCpuWindow = undefined;
    // A stalled read retains its one buffer and native request, even across resets.
    if (hostCpuSamplePending) {
      return;
    }
    let active = true;
    cancelHostCpuSample = () => {
      active = false;
    };
    hostCpuSamplePending = true;
    void readHostCpuTimes(hostCpuBuffer).then((times) => {
      hostCpuSamplePending = false;
      if (!active || nowMs() - at > CPU_SAMPLE_BUDGET_MS || !times) {
        return;
      }
      lastHostCpuWindow = { at, times };
      if (!health || !lastSnapshot || lastWallAt !== at) {
        return;
      }
      const hostUtilization =
        previous && at - previous.at === health.intervalMs
          ? hostCpuUtilization(times, previous.times)
          : undefined;
      lastSnapshot = {
        ...lastSnapshot,
        cpuBreakdown: {
          ...lastSnapshot.cpuBreakdown,
          ...(hostUtilization === undefined ? {} : { hostUtilization }),
          hostCpuCount: times.count,
        },
      };
    });
  };

  const captureWorkerCpu = (at: number, health?: GatewayEventLoopHealth) => {
    cancelWorkerCpuSample?.();
    const previous = lastWorkerCpuWindow;
    lastWorkerCpuWindow = undefined;
    // Bun 1.4.2 silently turns native worker-counter failures into zero. Main
    // thread and host counters remain usable; do not label that worker value idle.
    if (process.versions.bun || typeof Worker.prototype.cpuUsage !== "function") {
      return;
    }
    const { workers, revision, currentRevision } = getTrackedWorkerCpuSources();
    const accept = (usage: NodeJS.CpuUsage[]) => {
      if (revision !== currentRevision()) {
        return;
      }
      lastWorkerCpuWindow = { at, revision, usage };
      if (
        !health ||
        !lastSnapshot ||
        lastWallAt !== at ||
        !previous ||
        previous.revision !== revision ||
        at - previous.at !== health.intervalMs
      ) {
        return;
      }
      let total = 0;
      for (let index = 0; index < usage.length; index++) {
        const delta = cpuUsageDelta(usage[index], previous.usage[index]);
        if (delta === undefined) {
          return;
        }
        total += delta;
      }
      const workerCoreRatio = roundMetric(total / (health.intervalMs * 1_000));
      const mainThreadCoreRatio = health.cpuBreakdown?.mainThreadCoreRatio;
      lastSnapshot = {
        ...lastSnapshot,
        cpuBreakdown: {
          ...lastSnapshot.cpuBreakdown,
          workerCoreRatio,
          ...(mainThreadCoreRatio === undefined
            ? {}
            : {
                // Cross-thread reads are not atomic; this is an estimated residual.
                otherThreadsCoreRatio: roundMetric(
                  Math.max(0, health.cpuCoreRatio - mainThreadCoreRatio - workerCoreRatio),
                ),
              }),
        },
      };
    };
    if (!workers.length) {
      accept([]);
      return;
    }
    let active = true;
    cancelWorkerCpuSample = () => {
      active = false;
    };
    const readings = workers.map((worker) => worker.cpuUsage());
    void Promise.all(readings).then((usage) => {
      if (!active || nowMs() - at > CPU_SAMPLE_BUDGET_MS) {
        return;
      }
      if (usage.every(isValidCpuUsage)) {
        accept(usage);
      }
    });
  };

  try {
    histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_MONITOR_RESOLUTION_MS });
    histogram.enable();
  } catch {
    histogram = null;
  }

  const sample = () => {
    if (!histogram) {
      return;
    }

    const now = nowMs();
    const attributed = stalls.drain();
    if (
      attributed.stalls.length > 0 &&
      areDiagnosticsEnabledForProcess() &&
      hasInternalDiagnosticEventInterest("gateway.main_thread.stall")
    ) {
      const scoped = attributed.stalls.filter((stall) => stall.task !== "unattributed");
      if (scoped.length > 0) {
        runWithDiagnosticTraceContext(undefined, () =>
          emitInternalDiagnosticEvent({
            type: "gateway.main_thread.stall",
            stalls: scoped.map((stall) => ({
              task: stall.task,
              durationMs: stall.elapsedMs,
            })),
            dropped: attributed.dropped,
          }),
        );
      }
    }
    // Idle windows retain callback attribution and overdue-deadline detection without
    // the native histogram's 20 ms wakeup. Full resolution returns with active work.
    const delayMaxMs = Math.max(
      histogramEnabled ? nanosecondsToMilliseconds(histogram.max) : Math.max(0, now - sampleDueAt),
      attributed.delayMaxMs,
    );
    if (!histogramEnabled && delayMaxMs > EVENT_LOOP_DELAY_WARN_MS && !attributed.stalls.length) {
      // Idle has no heartbeat: its observed delay is the missed deadline through this wake.
      attributed.stalls.push({
        elapsedMs: now - sampleDueAt,
        startedAt: sampleDueAt,
        endedAt: now,
        task: "unattributed",
        taskMs: now - sampleDueAt,
      });
    }
    let longestStall: (typeof attributed.stalls)[number] | undefined;
    const reportedAtMs = Math.round(performance.timeOrigin + nowMs());
    for (const stall of attributed.stalls) {
      if (!longestStall || stall.elapsedMs > longestStall.elapsedMs) {
        longestStall = stall;
      }
      const task =
        stall.task === "unattributed"
          ? "task=unattributed"
          : `task=${JSON.stringify(stall.task.slice(0, 160))} taskMs=${Math.round(stall.taskMs)}`;
      const continuations =
        stall.promiseContinuations === undefined
          ? ""
          : ` promiseContinuations=${stall.promiseContinuations}`;
      const outboundHttp = stall.outboundHttp
        ? ` outboundHttp=${JSON.stringify(stall.outboundHttp)}`
        : "";
      log.warn(
        `main-thread stall: elapsedMs=${Math.round(stall.elapsedMs)} ${task} stallStartMs=${Math.round(performance.timeOrigin + stall.startedAt)} stallEndMs=${Math.round(performance.timeOrigin + stall.endedAt)} reportedAtMs=${reportedAtMs}${continuations}${outboundHttp}`,
      );
    }
    // Several callbacks may finish before reporting; profile only the longest captured interval.
    const profile = flightRecorder.sample(longestStall);
    if (profile) {
      log.warn(`main-thread stall profile: ${profile}`);
    }
    const intervalMs = Math.max(1, now - lastWallAt);
    const omitted = attributed.dropped + attributed.unattributedDropped;
    if (omitted > 0) {
      log.warn(`main-thread stall: omitted=${omitted} pendingLimit=8`);
    }
    if (
      delayMaxMs < EVENT_LOOP_DELAY_WARN_MS &&
      intervalMs < SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS
    ) {
      // Reset can leave an earlier wake pending; finish the new window on time.
      samplingJob = scheduleSample(SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS - intervalMs);
      return;
    }
    const delayP99Ms = histogramEnabled ? nanosecondsToMilliseconds(histogram.percentile(99)) : 0;

    const cpuUsage = readCpuUsage(lastCpuUsage);
    const currentEventLoopUtilization = readEventLoopUtilization();
    const utilization = roundMetric(
      readEventLoopUtilization(currentEventLoopUtilization, lastEventLoopUtilization).utilization,
    );
    const cpuTotalMs = roundMetric((cpuUsage.user + cpuUsage.system) / 1_000, 1);
    const cpuCoreRatio = roundMetric(cpuTotalMs / intervalMs);
    const mainThreadCpuUsage = readMainThreadCpuUsage();
    const mainThreadDelta = cpuUsageDelta(mainThreadCpuUsage, lastMainThreadCpuUsage);
    lastMainThreadCpuUsage = mainThreadCpuUsage;
    const reasons = classifyGatewayEventLoopHealthReasons({
      intervalMs,
      delayP99Ms,
      delayMaxMs,
      utilization,
      cpuCoreRatio,
    });
    const degraded = reasons.length > 0;
    if (degraded) {
      firstDegradedAtMs ??= now;
    } else {
      firstDegradedAtMs = null;
    }

    const health: GatewayEventLoopHealth = {
      degraded,
      degradedSinceMs:
        firstDegradedAtMs === null ? null : Math.max(0, Math.round(now - firstDegradedAtMs)),
      reasons,
      intervalMs,
      delayP99Ms,
      delayMaxMs,
      utilization,
      cpuCoreRatio,
      cpuBreakdown:
        mainThreadDelta === undefined
          ? {}
          : { mainThreadCoreRatio: roundMetric(mainThreadDelta / (intervalMs * 1_000)) },
    };

    histogram.reset();
    lastWallAt = now;
    lastCpuUsage = readCpuUsage();
    lastEventLoopUtilization = currentEventLoopUtilization;
    lastSnapshot = health;
    captureHostCpu(now, health);
    captureWorkerCpu(now, health);

    // Publish once at the sampling owner; readers never reset or commit observations.
    if (
      areDiagnosticsEnabledForProcess() &&
      hasInternalDiagnosticEventInterest("gateway.event_loop.sample")
    ) {
      runWithDiagnosticTraceContext(undefined, () =>
        emitInternalDiagnosticEvent({ type: "gateway.event_loop.sample", intervalMs, delayMaxMs }),
      );
    }
    samplingJob = scheduleSample(
      !degraded &&
        deps.isIdle?.() &&
        !hasInternalDiagnosticEventInterest("gateway.event_loop.sample")
        ? IDLE_SAMPLE_INTERVAL_MS
        : SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS,
    );
  };

  const scheduleSample = (delayMs: number) => {
    const enableHistogram = delayMs !== IDLE_SAMPLE_INTERVAL_MS;
    stalls.setEventLoopSampling(enableHistogram);
    if (histogram && histogramEnabled !== enableHistogram) {
      histogramEnabled = enableHistogram;
      if (enableHistogram) {
        histogram.reset();
        histogram.enable();
      } else {
        histogram.disable();
      }
    }
    const job = scheduler.schedule({
      id: "event-loop-health",
      delayMs,
      phase: delayMs === IDLE_SAMPLE_INTERVAL_MS ? "maintenance" : undefined,
      // Let the blocking task scope publish its stall before resetting the window.
      run: () => queueMicrotask(sample),
    });
    sampleDueAt = nowMs() + (job.atMs - scheduler.now());
    return job;
  };
  let samplingJob = histogram ? scheduleSample(SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS) : undefined;
  if (histogram) {
    captureHostCpu(lastWallAt);
    captureWorkerCpu(lastWallAt);
  }
  const unsubscribeInterest = onInternalDiagnosticEventInterest("gateway.event_loop.sample", () => {
    const now = nowMs();
    const nextSampleAt = Math.max(now, lastWallAt + SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS);
    if (histogram && nextSampleAt < sampleDueAt) {
      samplingJob = scheduleSample(nextSampleAt - now);
    }
  });

  const reset = () => {
    stalls.reset();
    histogram?.reset();
    lastWallAt = nowMs();
    lastCpuUsage = readCpuUsage();
    lastMainThreadCpuUsage = readMainThreadCpuUsage();
    cancelHostCpuSample?.();
    lastHostCpuWindow = undefined;
    lastEventLoopUtilization = readEventLoopUtilization();
    lastSnapshot = undefined;
    firstDegradedAtMs = null;
    cancelWorkerCpuSample?.();
    lastWorkerCpuWindow = undefined;
    if (histogram) {
      captureHostCpu(lastWallAt);
      captureWorkerCpu(lastWallAt);
      samplingJob = scheduleSample(SUSTAINED_LOAD_SAMPLE_MIN_INTERVAL_MS);
    }
  };

  return {
    snapshot: () => lastSnapshot,
    // The heartbeat consumes the sampler's snapshot without advancing its window.
    persistentDegradationSnapshot: () => {
      const current = lastSnapshot;
      return current?.degradedSinceMs != null &&
        current.degradedSinceMs >= PERSISTENT_DEGRADATION_WARN_AFTER_MS
        ? current
        : undefined;
    },
    reset,
    stop: () => {
      unsubscribeInterest();
      flightRecorder.stop();
      stalls.stop();
      samplingJob?.cancel();
      histogram?.disable();
      histogram = null;
      cancelHostCpuSample?.();
      lastHostCpuWindow = undefined;
      cancelWorkerCpuSample?.();
      lastWorkerCpuWindow = undefined;
      lastSnapshot = undefined;
      firstDegradedAtMs = null;
    },
  };
}
