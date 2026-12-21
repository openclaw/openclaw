import assert from "node:assert/strict";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type QueryResultRow } from "pg";
import {
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "../../packages/gateway-protocol/src/restart-unavailable.ts";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import { GatewayBenchResponseError } from "./gateway-bench-probes.ts";

export type StopRead<T> = {
  issuedAt: number;
  completedAt: number;
  matched: boolean;
  value?: T;
  error?: string;
};

export function stopError(error: unknown): string {
  if (error instanceof AggregateError) {
    return error.errors.map(stopError).join("; ");
  }
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export async function readStopEvidence<T>(
  read: () => Promise<T>,
  accepts: (value: T) => boolean,
  reads: StopRead<T>[],
): Promise<T> {
  const observation: StopRead<T> = { issuedAt: performance.now(), completedAt: 0, matched: false };
  reads.push(observation);
  try {
    const value = await read();
    observation.value = value;
    observation.matched = accepts(value);
    return value;
  } catch (error) {
    observation.error = stopError(error);
    throw error;
  } finally {
    observation.completedAt = performance.now();
  }
}

export async function stopDelay(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError" && error.cause === signal.reason) {
      signal.throwIfAborted();
    }
    throw error;
  }
}

export async function pollStopEvidence<T>(options: {
  read(): Promise<T>;
  accepts(value: T): boolean;
  reads: StopRead<T>[];
  signal: AbortSignal;
  deadlineAt: number;
}): Promise<T> {
  while (performance.now() < options.deadlineAt) {
    options.signal.throwIfAborted();
    const value = await readStopEvidence(
      () => options.read(),
      (observed) => options.accepts(observed),
      options.reads,
    );
    options.signal.throwIfAborted();
    const observation = options.reads.at(-1)!;
    if (observation.completedAt > options.deadlineAt) {
      // Keep the raw result (including a match), but never qualify a late completion.
      break;
    }
    if (observation.matched) {
      return value;
    }
    await stopDelay(20, options.signal);
  }
  throw new Error("Stop observation deadline exceeded");
}

export function isStopInjectAdmissionRefusal(error: unknown): boolean {
  if (!(error instanceof GatewayBenchResponseError) || !isRecord(error.cause)) {
    return false;
  }
  const wire = error.cause;
  return (
    wire.code === "UNAVAILABLE" &&
    isRecord(wire.details) &&
    wire.details.method === "chat.inject" &&
    (isGatewayRestartUnavailableError(wire) || isGatewaySuspendUnavailableError(wire))
  );
}

export type StopReply = {
  kind: "positive" | "negative" | "no-reply" | "invalid-response";
  ok: boolean;
  settledAt: number;
  receivedAt?: number;
  received?: {
    ok: boolean | null;
    aborted: boolean | null;
    runIdCount: number | null;
    runIds: (string | null)[] | null;
  };
  error?: string;
};

export async function observeStopReply(
  request: Promise<unknown>,
  runId: string,
): Promise<StopReply> {
  try {
    const reply = await request;
    const receivedAt = performance.now();
    const value = isRecord(reply) ? reply : {};
    const ids = Array.isArray(value.runIds) ? value.runIds : undefined;
    const received = {
      ok: typeof value.ok === "boolean" ? value.ok : null,
      aborted: typeof value.aborted === "boolean" ? value.aborted : null,
      runIdCount: ids?.length ?? null,
      runIds: ids?.slice(0, 2).map((id: unknown) => (id === runId ? runId : null)) ?? null,
    };
    const ok =
      received.ok === true &&
      received.aborted === true &&
      received.runIdCount === 1 &&
      received.runIds?.[0] === runId;
    const refused = received.ok === true && received.aborted === false && received.runIdCount === 0;
    return {
      kind: ok ? "positive" : refused ? "negative" : "invalid-response",
      ok,
      received,
      receivedAt,
      settledAt: receivedAt,
      ...(!ok ? { error: "Stop response did not confirm the requested run" } : {}),
    };
  } catch (error) {
    const settledAt = performance.now();
    return {
      kind: error instanceof GatewayBenchResponseError ? "negative" : "no-reply",
      ok: false,
      settledAt,
      ...(error instanceof GatewayBenchResponseError ? { receivedAt: settledAt } : {}),
      error: stopError(error),
    };
  }
}

export function stopReadCoverage<T>(
  reads: StopRead<T>[],
  issue: number,
  release: number,
  maximumGapMs = 100,
  deadlineAt = Infinity,
) {
  assert(Number.isFinite(issue) && release >= issue && maximumGapMs > 0);
  let previous = issue;
  let previousIssue = issue;
  let maximumGap = 0;
  let maximumIssueGap = 0;
  for (const read of reads) {
    assert(read.issuedAt >= previous && read.completedAt >= read.issuedAt, "Invalid read ordering");
    maximumGap = Math.max(maximumGap, read.completedAt - previous);
    maximumIssueGap = Math.max(maximumIssueGap, read.issuedAt - previousIssue);
    previous = read.completedAt;
    previousIssue = read.issuedAt;
  }
  const positive = reads.find(
    (read) => read.matched && !read.error && read.completedAt <= deadlineAt,
  );
  const negative = reads.findLast(
    (read) => !read.matched && !read.error && read.completedAt <= release,
  );
  const lower = reads.findLast(
    (read) => !read.matched && !read.error && (!positive || read.completedAt <= positive.issuedAt),
  );
  return {
    firstPositive: positive ?? null,
    lastNegativeBeforeRelease: negative ?? null,
    commitObservationBounds: positive
      ? { after: lower?.issuedAt ?? issue, by: positive.completedAt }
      : null,
    stopRelativeCommitBounds: positive
      ? { L: (lower?.issuedAt ?? issue) - issue, U: positive.completedAt - issue }
      : null,
    maximumIssueGapMs: maximumIssueGap,
    maximumPollGapMs: maximumGap,
    maximumAllowedGapMs: maximumGapMs,
    baselineCoverage:
      !positive ||
      reads.some((read) => read.error) ||
      !negative ||
      positive.completedAt < release ||
      release - negative.issuedAt > maximumGapMs ||
      maximumGap > maximumGapMs ||
      maximumIssueGap > maximumGapMs
        ? ("indeterminate" as const)
        : ("covered-bound-only" as const),
    candidateVisibleBeforeRelease: Boolean(positive && positive.completedAt < release),
    exactCommitTime: false,
  };
}

export class StopObservationGroup {
  readonly failures: { operation: string; error: string }[] = [];
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly pending: Promise<unknown>[] = [];
  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.controller.signal]);
  }
  start<T>(
    operation: string,
    action: () => Promise<T>,
    options: { cancelPeersOnFailure?: boolean } = {},
  ): Promise<T> {
    const pending = Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        this.failures.push({ operation, error: stopError(error) });
        if (options.cancelPeersOnFailure !== false) {
          this.controller.abort(error);
        }
        throw error;
      });
    this.pending.push(pending);
    void pending.catch(() => {});
    return pending;
  }
  async settle() {
    await Promise.allSettled(this.pending);
  }
  stop() {
    this.controller.abort(new Error("Stop observation window ended"));
  }
}

export type StopQueryRecord = {
  connection: string;
  operation: string;
  issuedAt: number;
  completedAt: number;
  outcome: "pending" | "ok" | "error";
  cleanup: boolean;
};

export class StopDatabase {
  private readonly socket = new Socket();
  private readonly client: Client;
  private closed = false;
  private failure: Error | undefined;
  private readonly abort = () =>
    this.socket.destroy(new Error("Stop database invocation deadline"));
  readonly queries: StopQueryRecord[] = [];
  private readonly name: string;
  private readonly signal: AbortSignal;
  private readonly deadlineAt: number;
  constructor(dsn: string, name: string, signal: AbortSignal, deadlineAt: number) {
    this.name = name;
    this.signal = signal;
    this.deadlineAt = deadlineAt;
    this.client = new Client({
      connectionString: dsn,
      application_name: name,
      stream: () => this.socket,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
      query_timeout: 5_000,
      pipeline: false,
    });
    this.socket.on("error", (error: Error) => {
      this.failure ??= error;
    });
    this.client.on("error", (error: Error) => {
      this.failure ??= error;
    });
    this.signal.addEventListener("abort", this.abort, { once: true });
  }
  async connect() {
    this.signal.throwIfAborted();
    await this.client.connect();
  }
  async query<T extends QueryResultRow = QueryResultRow>(
    operation: string,
    text: string,
    values?: unknown[],
    cleanup = false,
  ) {
    if (!cleanup) {
      this.signal.throwIfAborted();
      assert(performance.now() < this.deadlineAt, "Stop database deadline exceeded");
    }
    if (this.failure) {
      throw this.failure;
    }
    const record: StopQueryRecord = {
      connection: this.name,
      operation,
      issuedAt: performance.now(),
      completedAt: 0,
      outcome: "pending",
      cleanup,
    };
    this.queries.push(record);
    try {
      const config = {
        text,
        values,
        query_timeout: cleanup
          ? 5_000
          : Math.max(1, Math.min(5_000, this.deadlineAt - performance.now())),
      };
      const result = await this.client.query<T>(config);
      record.outcome = "ok";
      return result;
    } catch (error) {
      record.outcome = "error";
      this.socket.destroy(error instanceof Error ? error : new Error(stopError(error)));
      throw error;
    } finally {
      record.completedAt = performance.now();
    }
  }
  async close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.signal.removeEventListener("abort", this.abort);
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      this.socket.destroy();
    }, 5_000);
    try {
      await this.client.end();
    } finally {
      clearTimeout(timer);
    }
    assert(!forced, "Stop database close required forced socket termination");
  }
}

export async function releaseStopLock(options: {
  scheduledAt: number;
  signal: AbortSignal;
  timestamps: Record<string, number>;
  holder: Pick<StopDatabase, "queries"> & {
    query(operation: string, sql: string): Promise<unknown>;
  };
}) {
  await stopDelay(Math.max(0, options.scheduledAt - performance.now()), options.signal);
  const index = options.holder.queries.length;
  const pending = options.holder.query("release-holder", "ROLLBACK");
  const record = options.holder.queries[index];
  if (record) {
    options.timestamps.releaseIssued = record.issuedAt;
  }
  await pending;
  assert(
    record?.operation === "release-holder" && record.outcome === "ok",
    "Rollback acknowledgment missing",
  );
  options.timestamps.releaseCompleted = record.completedAt;
}

export function classifyStopProviderClose(issue: number | undefined, at: number, cleanup: boolean) {
  return cleanup
    ? ("cleanup" as const)
    : issue === undefined || at < issue
      ? ("setup" as const)
      : ("observation" as const);
}

export function latestCompletedStopRead<T>(reads: readonly StopRead<T>[], at: number) {
  return reads
    .filter((read) => read.completedAt > 0 && read.completedAt <= at)
    .toSorted((a, b) => a.completedAt - b.completedAt)
    .at(-1);
}

export type StopAppendRow = { session_id: string; event_id: string };
export function observeIndependentStopAppend(options: {
  sessionId: string;
  before: readonly StopAppendRow[];
  read(): Promise<StopAppendRow[]>;
  reply: Promise<{ messageId: string }>;
  reads: StopRead<StopAppendRow[]>[];
  signal: AbortSignal;
  deadlineAt: number;
}) {
  const known = new Set(options.before.map((row) => row.event_id));
  assert(
    options.before.every((row) => row.session_id === options.sessionId),
    "Wrong append snapshot session",
  );
  const visible = pollStopEvidence({
    read: async () => {
      const rows = await options.read();
      assert(
        rows.every((row) => row.session_id === options.sessionId),
        "Wrong append observation session",
      );
      const added = rows.filter((row) => !known.has(row.event_id));
      assert(added.length <= 1, "Ambiguous new append identities");
      return added;
    },
    accepts: (rows) => rows.length === 1,
    reads: options.reads,
    signal: options.signal,
    deadlineAt: options.deadlineAt,
  });
  const correlated = Promise.all([visible, options.reply]).then(([rows, reply]) => {
    assert.equal(
      rows[0]!.event_id,
      reply.messageId,
      "Append reply does not match independently observed row",
    );
    return reply.messageId;
  });
  void visible.catch(() => {});
  void correlated.catch(() => {});
  return { visible, correlated };
}

export async function withStopQueryEvidence<T>(options: {
  begin: number;
  sources: readonly { queries: readonly StopQueryRecord[] }[];
  record(evidence: {
    queryRecords: StopQueryRecord[];
    queryScope: { begin: number; end: number; description: string };
  }): void;
  run(): Promise<T>;
}): Promise<T> {
  try {
    return await options.run();
  } finally {
    options.record({
      queryRecords: options.sources
        .flatMap((source) => source.queries)
        .filter((query) => query.issuedAt >= options.begin)
        .toSorted((a, b) => a.issuedAt - b.issuedAt),
      queryScope: {
        begin: options.begin,
        end: performance.now(),
        description:
          "All controller PostgreSQL statements from sample setup through cleanup; includes polling, counters, holder and append visibility; excludes connect/end",
      },
    });
  }
}

export function assertStopWarmupEvidence(sample: {
  failures: readonly unknown[];
  cleanupFailures: readonly unknown[];
  reply?: StopReply;
  postgres?: { coverage: { complete: boolean } };
  host?: { coverage: { complete: boolean } };
  timestamps: { releaseScheduled?: number; releaseIssued?: number; releaseCompleted?: number };
}) {
  assert(
    sample.failures.length === 0 && sample.cleanupFailures.length === 0,
    "Warmup did not settle cleanly",
  );
  assert(sample.reply?.ok && sample.reply.kind === "positive", "Warmup Stop was not successful");
  assert(sample.postgres?.coverage.complete, "Warmup PostgreSQL attribution incomplete");
  assert(sample.host?.coverage.complete, "Warmup host attribution incomplete");
  assertStopReleaseTiming(sample.timestamps);
}

export function assertStopReleaseTiming(timestamps: {
  releaseScheduled?: number;
  releaseIssued?: number;
  releaseCompleted?: number;
}) {
  const { releaseScheduled, releaseIssued, releaseCompleted } = timestamps;
  assert(
    typeof releaseScheduled === "number" &&
      Number.isFinite(releaseScheduled) &&
      typeof releaseIssued === "number" &&
      Number.isFinite(releaseIssued) &&
      typeof releaseCompleted === "number" &&
      Number.isFinite(releaseCompleted),
    "Release timing incomplete",
  );
  assert(Math.abs(releaseIssued - releaseScheduled) <= 250, "Release issue outside bound");
  assert(
    releaseCompleted >= releaseIssued && releaseCompleted - releaseIssued <= 250,
    "Release acknowledgment outside bound",
  );
}
