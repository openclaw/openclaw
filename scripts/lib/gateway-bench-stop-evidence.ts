import assert from "node:assert/strict";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Client, type QueryResultRow } from "pg";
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
    if (options.reads.at(-1)?.matched) {
      return value;
    }
    await delay(20, undefined, { signal: options.signal });
  }
  throw new Error("Stop observation deadline exceeded");
}

export type StopReply = {
  kind: "positive" | "negative" | "no-reply";
  ok: boolean;
  settledAt: number;
  receivedAt?: number;
  error?: string;
};

export async function observeStopReply(
  request: Promise<unknown>,
  runId: string,
): Promise<StopReply> {
  try {
    const reply = await request;
    const receivedAt = performance.now();
    const value = reply && typeof reply === "object" ? (reply as Record<string, unknown>) : {};
    const ok =
      value.aborted === true && Array.isArray(value.runIds) && value.runIds.includes(runId);
    return {
      kind: ok ? "positive" : "negative",
      ok,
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
) {
  assert(Number.isFinite(issue) && release >= issue && maximumGapMs > 0);
  let previous = issue;
  let maximumGap = 0;
  for (const read of reads) {
    assert(read.issuedAt >= previous && read.completedAt >= read.issuedAt, "Invalid read ordering");
    maximumGap = Math.max(maximumGap, read.completedAt - previous);
    previous = read.completedAt;
  }
  const positive = reads.find((read) => read.matched && !read.error);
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
    maximumPollGapMs: maximumGap,
    maximumAllowedGapMs: maximumGapMs,
    baselineCoverage:
      !positive ||
      reads.some((read) => read.error) ||
      !negative ||
      positive.completedAt < release ||
      release - negative.issuedAt > maximumGapMs ||
      maximumGap > maximumGapMs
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
  start<T>(operation: string, action: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve()
      .then(action)
      .catch((error: unknown) => {
        this.failures.push({ operation, error: stopError(error) });
        this.controller.abort(error);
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
  release(): Promise<void>;
}) {
  await delay(Math.max(0, options.scheduledAt - performance.now()), undefined, {
    signal: options.signal,
  });
  options.timestamps.releaseIssued = performance.now();
  await options.release();
  options.timestamps.released = performance.now();
}

export function classifyStopProviderClose(issue: number | undefined, at: number, cleanup: boolean) {
  return cleanup
    ? ("cleanup" as const)
    : issue === undefined || at < issue
      ? ("setup" as const)
      : ("observation" as const);
}
