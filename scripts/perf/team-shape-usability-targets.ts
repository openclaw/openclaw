/**
 * The one judge for Gateway usability targets T1 to T5, shared by every SRE
 * experiment (team-shape-stress.ts --sre-targets and the chaos scripts).
 *
 * Latency targets are anchored to a no-fault baseline run of the same harness,
 * build and host (S0), not to borrowed thresholds: a faulted run fails when its
 * p99 exceeds max(BASELINE_FACTOR x S0 p99, S0 p99 + BASELINE_FLOOR_MS). Without a
 * baseline the run is the baseline and its latency rows report BASELINE.
 * Anything not measured stays undefined and is reported as NOT MEASURED, never
 * as a pass. Sources: scripts/perf/team-shape-stress.md, "Usability targets".
 */

const USABILITY_TARGETS = {
  /** Provisional factor over S0's own p99; firm it up with an A/A control run (--aa-pairs). */
  baselineFactor: 2,
  /** LOAD_DEGRADATION_DELAY_COEVIDENCE_MS in src/gateway/server/event-loop-health.ts. */
  baselineFloorMs: 25,
  /** Provisional CPU target for this harness, not event-loop utilization. */
  mainThreadBusyPercent: 95,
  /** Reference only, not a target: DEFAULT_WS_SLOW_MS in src/gateway/ws-logging.ts. */
  slowCallLogMs: 1_000,
  /**
   * T5, provisional (lane 2 proposal; check against S0): after the load stops, open
   * roots return to within this many of the first in-load sample...
   */
  rootQuiesceMargin: 5,
  /** ...and the least-squares slope of the in-run samples stays at or below this, per minute. */
  rootSlopePerMinute: 0.5,
} as const;

type UsabilityVerdict =
  | "PASS"
  | "FAIL"
  | "NOT MEASURED"
  | "NOT APPLICABLE"
  | "INVALID FAULT"
  | "BASELINE";

export type UsabilityTargetRow = {
  id: string;
  target: string;
  measured: string;
  verdict: UsabilityVerdict;
};

type Latency = { p99Ms: number; count: number };

export type UsabilityMeasurements = {
  /** Invalid fault attribution prevents passing verdicts; observed failures remain visible. */
  invalidFault?: string;
  chatSend?: Latency;
  /** busyPercent: main-thread CPU, in percent of one core; not event-loop utilization. */
  eventLoop?: { p99Ms?: number; busyPercent?: number; scope: string };
  health?: Latency;
  healthUnavailable?: boolean;
  stop?: Latency;
  stopUnavailable?: boolean;
  restarts?: Array<{
    shutdownMs: number;
    /** The Gateway's own shutdown deadline for that restart (status.shutdownBudget.timeoutMs). */
    deadlineMs: number;
    exitCode: number | null;
    signal?: string | null;
    deadlineReached: boolean;
  }>;
  rootRequests?: {
    /** Samples during the load; the first one is the floor. */
    samples: Array<{ elapsedMs: number; count: number }>;
    /** Open roots after the load stopped and a quiet wait. */
    quiesce?: number;
  };
};

const observedMetric = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const judged = (ok: boolean | undefined): UsabilityVerdict =>
  ok === undefined ? "NOT MEASURED" : ok ? "PASS" : "FAIL";

/** The limit a faulted run's p99 must stay under, from the S0 p99 of the same metric. */
function baselineLimitMs(baselineP99Ms: number) {
  return Math.max(
    baselineP99Ms * USABILITY_TARGETS.baselineFactor,
    baselineP99Ms + USABILITY_TARGETS.baselineFloorMs,
  );
}

function latencyRow(
  id: string,
  name: string,
  value: Latency | undefined,
  baseline: Latency | undefined,
  hasBaseline: boolean,
): UsabilityTargetRow {
  const measured = value?.count
    ? `p99 ${value.p99Ms.toFixed(1)} ms (n=${value.count})`
    : "no sample";
  if (!hasBaseline) {
    return {
      id,
      target: `${name} p99, recorded as the S0 anchor`,
      measured,
      verdict: value?.count ? "BASELINE" : "NOT MEASURED",
    };
  }
  const limit = baseline?.count ? baselineLimitMs(baseline.p99Ms) : undefined;
  return {
    id,
    target:
      limit === undefined
        ? `${name} p99 within the S0 rule (S0 has no sample)`
        : `${name} p99 <= ${limit.toFixed(1)} ms (S0 p99 ${baseline!.p99Ms.toFixed(1)} ms)`,
    measured,
    verdict: judged(value?.count && limit !== undefined ? value.p99Ms <= limit : undefined),
  };
}

/** Least-squares slope in roots per minute; undefined with fewer than 3 samples. */
function rootSlopePerMinute(samples: ReadonlyArray<{ elapsedMs: number; count: number }>) {
  if (samples.length < 3) {
    return undefined;
  }
  const xs = samples.map((sample) => sample.elapsedMs / 60_000);
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const meanY = samples.reduce((sum, sample) => sum + sample.count, 0) / samples.length;
  let num = 0;
  let den = 0;
  samples.forEach((sample, index) => {
    num += (xs[index]! - meanX) * (sample.count - meanY);
    den += (xs[index]! - meanX) ** 2;
  });
  return den === 0 ? undefined : num / den;
}

/** Judges one run; pass the S0 run's measurements as `baseline` for every faulted run. */
export function judgeUsabilityTargets(
  m: UsabilityMeasurements,
  baseline?: UsabilityMeasurements,
): UsabilityTargetRow[] {
  const hasBaseline = baseline !== undefined;
  const rows: UsabilityTargetRow[] = [];
  if (m.invalidFault) {
    rows.push({
      id: "fault",
      target: "the injected fault behaves as designed",
      measured: m.invalidFault,
      verdict: "INVALID FAULT",
    });
  }
  rows.push(latencyRow("T1", "chat.send", m.chatSend, baseline?.chatSend, hasBaseline));
  const cpu = observedMetric(m.eventLoop?.busyPercent);
  const loopDelay = observedMetric(m.eventLoop?.p99Ms);
  const baselineDelay = observedMetric(baseline?.eventLoop?.p99Ms);
  const busy = cpu === undefined ? undefined : cpu < USABILITY_TARGETS.mainThreadBusyPercent;
  rows.push({
    id: "T2a",
    target: `main-thread CPU < ${USABILITY_TARGETS.mainThreadBusyPercent} % (provisional harness target)`,
    measured:
      m.eventLoop && cpu !== undefined
        ? `busy ${cpu.toFixed(1)} % (${m.eventLoop.scope})`
        : "no sample",
    verdict: judged(busy),
  });
  rows.push(
    latencyRow(
      "T2b",
      "event loop delay",
      loopDelay === undefined ? undefined : { p99Ms: loopDelay, count: 1 },
      baselineDelay === undefined ? undefined : { p99Ms: baselineDelay, count: 1 },
      hasBaseline,
    ),
  );
  for (const [id, label, key, unavailable] of [
    ["T3a", "health", "health", m.healthUnavailable],
    ["T3b", "Stop (chat.abort)", "stop", m.stopUnavailable],
  ] as const) {
    rows.push(
      unavailable
        ? { id, target: `${label} responds`, measured: "service request failed", verdict: "FAIL" }
        : latencyRow(id, label, m[key], baseline?.[key], hasBaseline),
    );
  }
  const restarts = m.restarts ?? [];
  const restartEvidenceComplete = restarts.every(
    (r) =>
      Number.isFinite(r.shutdownMs) &&
      r.shutdownMs >= 0 &&
      Number.isFinite(r.deadlineMs) &&
      r.deadlineMs > 0 &&
      typeof r.deadlineReached === "boolean" &&
      (Number.isInteger(r.exitCode) || (typeof r.signal === "string" && r.signal.length > 0)),
  );
  const late = restarts.filter(
    (r) =>
      (typeof r.deadlineReached === "boolean" && r.deadlineReached) ||
      (typeof r.signal === "string" && r.signal.length > 0) ||
      (Number.isInteger(r.exitCode) && r.exitCode !== 0) ||
      (Number.isFinite(r.shutdownMs) &&
        Number.isFinite(r.deadlineMs) &&
        r.deadlineMs > 0 &&
        r.shutdownMs >= r.deadlineMs),
  );
  rows.push({
    id: "T4",
    target: "every restart exits 0 before the Gateway's own shutdown deadline",
    measured: !restarts.length
      ? "no restart in this run"
      : `${late.length} confirmed failures of ${restarts.length}; ${restarts.map((r) => (r.signal ? `signal ${r.signal}` : Number.isInteger(r.exitCode) ? `exit ${r.exitCode}` : "exit unknown")).join(", ")}; ${restartEvidenceComplete ? `slowest ${Math.max(...restarts.map((r) => r.shutdownMs))} ms; shortest deadline ${Math.min(...restarts.map((r) => r.deadlineMs))} ms` : "some timing or exit evidence missing"}`,
    verdict: !restarts.length
      ? "NOT APPLICABLE"
      : late.length
        ? "FAIL"
        : judged(restartEvidenceComplete ? true : undefined),
  });
  const roots = m.rootRequests;
  const slope = roots ? rootSlopePerMinute(roots.samples) : undefined;
  const floor = roots?.samples[0]?.count;
  const quietCount = observedMetric(roots?.quiesce);
  const quietOk =
    roots && floor !== undefined && quietCount !== undefined
      ? quietCount <= floor + USABILITY_TARGETS.rootQuiesceMargin
      : undefined;
  const slopeOk = slope === undefined ? undefined : slope <= USABILITY_TARGETS.rootSlopePerMinute;
  rows.push({
    id: "T5 (provisional)",
    target: `open roots after load <= first sample + ${USABILITY_TARGETS.rootQuiesceMargin}, slope <= ${USABILITY_TARGETS.rootSlopePerMinute}/min`,
    measured:
      roots && floor !== undefined
        ? `floor ${floor}, after quiet ${quietCount ?? "n/a"}, slope ${slope === undefined ? "n/a (<3 samples)" : `${slope.toFixed(2)}/min`} (${roots.samples.length} samples)`
        : "no sample",
    verdict: judged(
      quietOk === false || slopeOk === false
        ? false
        : quietOk === true && slopeOk === true
          ? true
          : undefined,
    ),
  });
  if (m.invalidFault) {
    for (const row of rows) {
      if (row.verdict === "PASS" || row.verdict === "BASELINE") {
        row.verdict = "INVALID FAULT";
      }
    }
  }
  return rows;
}

/**
 * One-word result: INVALID FAULT, else FAIL, else BASELINE (an S0 run, where a FAIL on an
 * absolute line still means the shape is too heavy for the host), else PASS.
 */
function overallUsabilityVerdict(rows: readonly UsabilityTargetRow[]) {
  for (const verdict of ["INVALID FAULT", "FAIL", "NOT MEASURED", "BASELINE", "PASS"] as const) {
    if (rows.some((row) => row.verdict === verdict)) {
      return verdict;
    }
  }
  return "NOT MEASURED";
}

/** Markdown table a stranger can read without the lane reports. */
export function formatUsabilityTargets(title: string, rows: readonly UsabilityTargetRow[]) {
  return [
    `### ${title}: ${overallUsabilityVerdict(rows)}`,
    "",
    "| id | target | measured | verdict |",
    "|---|---|---|---|",
    ...rows.map((row) => `| ${row.id} | ${row.target} | ${row.measured} | ${row.verdict} |`),
    "",
    `Reference only: the Gateway logs a call as slow at ${USABILITY_TARGETS.slowCallLogMs} ms (DEFAULT_WS_SLOW_MS).`,
    "",
  ].join("\n");
}
