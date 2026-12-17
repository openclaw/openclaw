import assert from "node:assert/strict";

type StatementKind = "advisory" | "begin" | "commit" | "rollback" | "read" | "write" | "other";
type Counter = {
  queryId: string;
  kind: StatementKind;
  calls: number;
  rows: number;
  planMs: number;
  execMs: number;
};
export type PostgresWorkSnapshot = {
  roleOid: number;
  reset: string;
  dealloc: number;
  statements: Counter[];
};
export type PostgresStatementRow = {
  queryid: string;
  query: string;
  calls: number;
  rows: number;
  plan_ms: number;
  exec_ms: number;
};

function kind(query: string): StatementKind {
  const first = /^\s*([a-z]+)/i.exec(query)?.[1]?.toUpperCase();
  if (first === "COMMIT" || first === "END") {
    return "commit";
  }
  if (first === "ROLLBACK") {
    return "rollback";
  }
  if (first === "BEGIN" || first === "START") {
    return "begin";
  }
  if (first === "SELECT" && /\bpg_(?:try_)?advisory_(?:xact_)?lock(?:_shared)?\b/i.test(query)) {
    return "advisory";
  }
  if (first === "SELECT" || first === "SHOW") {
    return "read";
  }
  if (first === "INSERT" || first === "UPDATE" || first === "DELETE" || first === "MERGE") {
    return "write";
  }
  return "other";
}

export function normalizePostgresWork(
  roleOid: number,
  reset: string,
  dealloc: number,
  rows: PostgresStatementRow[],
): PostgresWorkSnapshot {
  assert(Number.isSafeInteger(roleOid) && roleOid > 0, "Invalid statistics role");
  assert(typeof reset === "string" && reset.length > 0, "Missing statistics reset identity");
  assert(Number.isSafeInteger(dealloc) && dealloc >= 0, "Invalid statistics eviction count");
  const seen = new Set<string>();
  const statements = rows.map((row): Counter => {
    assert(
      typeof row.queryid === "string" && /^-?\d+$/.test(row.queryid) && !seen.has(row.queryid),
      "Invalid or duplicate statement identity",
    );
    seen.add(row.queryid);
    assert(typeof row.query === "string", "Missing statement classification input");
    assert(
      Number.isSafeInteger(row.calls) &&
        row.calls >= 0 &&
        Number.isSafeInteger(row.rows) &&
        row.rows >= 0,
      "Invalid statement count",
    );
    assert(
      Number.isFinite(row.plan_ms) &&
        row.plan_ms >= 0 &&
        Number.isFinite(row.exec_ms) &&
        row.exec_ms >= 0,
      "Invalid statement duration",
    );
    return {
      queryId: row.queryid,
      kind: kind(row.query),
      calls: row.calls,
      rows: row.rows,
      planMs: row.plan_ms,
      execMs: row.exec_ms,
    };
  });
  return { roleOid, reset, dealloc, statements };
}

export function diffPostgresWork(before: PostgresWorkSnapshot, after: PostgresWorkSnapshot) {
  assert(
    before.roleOid === after.roleOid && before.reset === after.reset,
    "PostgreSQL statistics identity changed",
  );
  assert(
    before.dealloc === after.dealloc,
    "PostgreSQL statistics evicted entries during the window",
  );
  const previous = new Map(before.statements.map((entry) => [entry.queryId, entry]));
  const result: Counter[] = [];
  for (const current of after.statements) {
    const old = previous.get(current.queryId);
    assert(!old || old.kind === current.kind, "Statement classification changed");
    previous.delete(current.queryId);
    const delta = {
      queryId: current.queryId,
      kind: current.kind,
      calls: current.calls - (old?.calls ?? 0),
      rows: current.rows - (old?.rows ?? 0),
      planMs: current.planMs - (old?.planMs ?? 0),
      execMs: current.execMs - (old?.execMs ?? 0),
    };
    assert(
      delta.calls >= 0 && delta.rows >= 0 && delta.planMs >= 0 && delta.execMs >= 0,
      "PostgreSQL statistics counters regressed",
    );
    if (delta.calls > 0 || delta.rows > 0 || delta.planMs > 0 || delta.execMs > 0) {
      result.push(delta);
    }
  }
  assert(previous.size === 0, "PostgreSQL statistics lost statement identities");
  return {
    statements: result,
    coverage: {
      complete: ["read", "write", "advisory", "commit"].every((required) =>
        result.some((entry) => entry.kind === required && entry.calls > 0),
      ),
      missing: ["read", "write", "advisory", "commit"].filter(
        (required) => !result.some((entry) => entry.kind === required && entry.calls > 0),
      ),
      scope:
        "positive role-scoped statement deltas; zero or absent classes are unavailable, not measured zero work",
    },
    explicitCommitOnly: true,
    executionIncludesServerWaits: true,
    additiveAcrossLayers: false,
  };
}

type ResourcePoint = {
  atMonotonicMicros: number;
  cpu: { user: number; system: number };
  mainThreadCpu: { user: number; system: number } | null;
  rssBytes: number;
};

export function selectStopHostWindow(capture: unknown, pid: number, begin: number, end: number) {
  assert(capture && typeof capture === "object", "Missing host capture");
  const value = capture as Record<string, unknown>;
  assert(
    value.schemaVersion === 1 &&
      value.pid === pid &&
      value.threadId === 0 &&
      value.isMainThread === true,
    "Host capture process identity mismatch",
  );
  assert(value.dropped === 0 && value.invalid === 0, "Host capture lost observations");
  assert(
    Number.isSafeInteger(begin) && Number.isSafeInteger(end) && begin < end,
    "Invalid host observation window",
  );
  assert(
    Array.isArray(value.events) && Array.isArray(value.resources),
    "Host capture arrays are missing",
  );
  assert(value.sampleIntervalMs === 100, "Unknown resource sampling interval");
  const nonnegative = (input: unknown): input is number =>
    typeof input === "number" && Number.isFinite(input) && input >= 0;
  const resources = value.resources as ResourcePoint[];
  let previous = -1;
  let priorSample: ResourcePoint | undefined;
  for (const sample of resources) {
    assert(
      Number.isSafeInteger(sample.atMonotonicMicros) && sample.atMonotonicMicros >= previous,
      "Resource timestamps regressed",
    );
    previous = sample.atMonotonicMicros;
    assert(
      nonnegative(sample.rssBytes) &&
        nonnegative(sample.cpu?.user) &&
        nonnegative(sample.cpu?.system) &&
        nonnegative(sample.mainThreadCpu?.user) &&
        nonnegative(sample.mainThreadCpu?.system),
      "Missing resource counters",
    );
    if (priorSample) {
      assert(
        sample.cpu.user >= priorSample.cpu.user &&
          sample.cpu.system >= priorSample.cpu.system &&
          sample.mainThreadCpu!.user >= priorSample.mainThreadCpu!.user &&
          sample.mainThreadCpu!.system >= priorSample.mainThreadCpu!.system,
        "Resource counters regressed",
      );
    }
    priorSample = sample;
  }
  const before = resources.findLast((sample) => sample.atMonotonicMicros <= begin);
  const after = resources.find((sample) => sample.atMonotonicMicros >= end);
  assert(
    before && after && before.mainThreadCpu && after.mainThreadCpu,
    "Resource samples do not bracket the window",
  );
  const cpu = {
    user: after.cpu.user - before.cpu.user,
    system: after.cpu.system - before.cpu.system,
  };
  const mainThreadCpu = {
    user: after.mainThreadCpu.user - before.mainThreadCpu.user,
    system: after.mainThreadCpu.system - before.mainThreadCpu.system,
  };
  assert(
    Object.values(cpu).every(nonnegative) && Object.values(mainThreadCpu).every(nonnegative),
    "CPU counters regressed",
  );
  const events = value.events.filter((entry: unknown) => {
    assert(entry && typeof entry === "object", "Invalid host event");
    const row = entry as Record<string, unknown>;
    assert(Number.isSafeInteger(row.atMonotonicMicros), "Host event timestamp missing");
    return (row.atMonotonicMicros as number) >= begin && (row.atMonotonicMicros as number) <= end;
  });
  assert(events.length > 0, "No host work observations in the window");
  const coveredResources = resources.filter(
    (point) =>
      point.atMonotonicMicros >= before.atMonotonicMicros &&
      point.atMonotonicMicros <= after.atMonotonicMicros,
  );
  const maximumResourceGapMs = Math.max(
    ...coveredResources
      .slice(1)
      .map(
        (point, index) =>
          (point.atMonotonicMicros - coveredResources[index]!.atMonotonicMicros) / 1000,
      ),
  );
  const missing: string[] = [];
  for (const [channel, field] of [
    ["openclaw.agent-database.reservation", "queueWaitMs"],
    ["openclaw.worker.task", "queueMs"],
  ]) {
    if (
      !events.some((entry) => {
        const event = entry as Record<string, unknown>;
        return event.channel === channel && nonnegative(event[field!]);
      })
    ) {
      missing.push(channel! + "." + field!);
    }
  }
  if (maximumResourceGapMs > 250) {
    missing.push("resource-sampling-gap");
  }
  return {
    events,
    coverage: {
      complete: missing.length === 0,
      missing,
      maximumResourceGapMs,
      maximumAllowedResourceGapMs: 250,
      beginBracketGapMs: (begin - before.atMonotonicMicros) / 1000,
      endBracketGapMs: (after.atMonotonicMicros - end) / 1000,
    },
    cpuMicros: cpu,
    mainThreadCpuMicros: mainThreadCpu,
    sampledPeakRssBytes: Math.max(
      ...resources
        .filter(
          (sample) =>
            sample.atMonotonicMicros >= before.atMonotonicMicros &&
            sample.atMonotonicMicros <= after.atMonotonicMicros,
        )
        .map((sample) => sample.rssBytes),
    ),
    enclosingSampleWindow: { begin: before.atMonotonicMicros, end: after.atMonotonicMicros },
    requestedWindow: { begin, end },
    resourceSampleIntervalMs: value.sampleIntervalMs,
    scope:
      "Gateway process and main thread; completed host events in window, not an additive critical-path decomposition",
  };
}
