import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { RateLimitError, readDiscordRateLimitBucket, readRetryAfter } from "./rest-errors.js";
import {
  createBucketKey,
  createRouteKey,
  isInteractionCallback,
  readHeaderNumber,
  readResetAt,
  resolveRateLimitResetAt,
} from "./rest-routes.js";

export type RequestPriority = "critical" | "standard" | "background";
export type RequestQuery = Record<string, string | number | boolean>;

type ScheduledRequestState = "queued" | "dispatched" | "settled";

type ScheduledRequest<TData> = {
  method: string;
  path: string;
  data?: TData;
  priority: RequestPriority;
  query?: RequestQuery;
  routeKey: string;
  retryAt?: number;
  retryCount: number;
  seq: number;
  state: ScheduledRequestState;
  signal?: AbortSignal;
  detachAbort?: () => void;
  resolve: (value?: unknown) => void;
  reject: (reason: Error) => void;
};

type LaneQueues<TData> = Record<RequestPriority, Array<ScheduledRequest<TData>>>;

type BucketState<TData> = {
  active: number;
  limit?: number;
  pending: LaneQueues<TData>;
  remaining?: number;
  resetAt: number;
  routeKeys: Set<string>;
};

const MAX_QUEUE_SIZE = 1000;
const MAX_CONCURRENT_WORKERS = 4;
const MAX_RATE_LIMIT_RETRIES = 3;
const requestPriorities = ["critical", "standard", "background"] as const;
const laneSchedule: readonly RequestPriority[] = [
  "critical",
  "critical",
  "critical",
  "critical",
  "critical",
  "critical",
  "standard",
  "standard",
  "standard",
  "background",
];

function countPending<TData>(bucket: BucketState<TData>): number {
  return requestPriorities.reduce((count, lane) => count + bucket.pending[lane].length, 0);
}

function insertQueuedRequest<TData>(
  queue: Array<ScheduledRequest<TData>>,
  request: ScheduledRequest<TData>,
): void {
  let index = queue.length;
  while (index > 0 && queue[index - 1]!.seq > request.seq) {
    index -= 1;
  }
  queue.splice(index, 0, request);
}

export class RestScheduler<TData> {
  private activeWorkers = 0;
  private buckets = new Map<string, BucketState<TData>>();
  private drainTimer: NodeJS.Timeout | undefined;
  private drainTimerAt: number | undefined;
  private globalRateLimitUntil = 0;
  private laneCursor = 0;
  private nextRequestSeq = 0;
  private queuedByLane: Record<RequestPriority, number> = {
    critical: 0,
    standard: 0,
    background: 0,
  };
  private outstandingRequests = 0;
  private routeBuckets = new Map<string, string>();

  constructor(private readonly executor: (request: ScheduledRequest<TData>) => Promise<unknown>) {}

  enqueue(params: {
    method: string;
    path: string;
    data?: TData;
    priority: RequestPriority;
    query?: RequestQuery;
    signal?: AbortSignal;
  }): Promise<unknown> {
    if (this.outstandingRequests >= MAX_QUEUE_SIZE) {
      throw new Error("Discord request queue is full");
    }
    const signal = params.signal;
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    const routeKey = createRouteKey(params.method, params.path);
    const bucket = this.getBucket(this.routeBuckets.get(routeKey) ?? routeKey);
    return new Promise((resolve, reject) => {
      const request: ScheduledRequest<TData> = {
        ...params,
        routeKey,
        retryCount: 0,
        seq: this.nextRequestSeq++,
        state: "queued",
        resolve: (value) => {
          this.settleRequest(request);
          resolve(value);
        },
        reject: (reason) => {
          this.settleRequest(request);
          reject(reason);
        },
      };
      if (signal) {
        const onAbort = () => this.cancelQueuedRequest(request);
        signal.addEventListener("abort", onAbort, { once: true });
        request.detachAbort = () => signal.removeEventListener("abort", onAbort);
      }
      this.outstandingRequests += 1;
      this.queuedByLane[params.priority] += 1;
      bucket.pending[params.priority].push(request);
      this.drainQueues();
    });
  }

  private settleRequest(request: ScheduledRequest<TData>): void {
    if (request.state === "settled") {
      return;
    }
    request.state = "settled";
    request.detachAbort?.();
    request.detachAbort = undefined;
    this.outstandingRequests = Math.max(0, this.outstandingRequests - 1);
  }

  private hasWaitingRequests(): boolean {
    return requestPriorities.some((lane) => this.queuedByLane[lane] > 0);
  }

  private recordDequeue(lane: RequestPriority): void {
    this.queuedByLane[lane] = Math.max(0, this.queuedByLane[lane] - 1);
    if (this.drainTimer && !this.hasWaitingRequests()) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
      this.drainTimerAt = undefined;
    }
  }

  private cancelQueuedRequest(request: ScheduledRequest<TData>): void {
    if (request.state !== "queued") {
      return;
    }
    for (const bucket of this.buckets.values()) {
      for (const lane of requestPriorities) {
        const queue = bucket.pending[lane];
        const index = queue.indexOf(request);
        if (index < 0) {
          continue;
        }
        queue.splice(index, 1);
        this.recordDequeue(lane);
        request.reject(abortReason(request.signal));
        return;
      }
    }
    request.reject(abortReason(request.signal));
  }

  private getBucket(key: string): BucketState<TData> {
    const existing = this.buckets.get(key);
    if (existing) {
      return existing;
    }
    const bucket: BucketState<TData> = {
      active: 0,
      pending: { critical: [], standard: [], background: [] },
      resetAt: 0,
      routeKeys: new Set([key]),
    };
    this.buckets.set(key, bucket);
    return bucket;
  }

  private bindRouteToBucket(routeKey: string, bucketKey: string): BucketState<TData> {
    const target = this.getBucket(bucketKey);
    target.routeKeys.add(routeKey);
    this.routeBuckets.set(routeKey, bucketKey);
    const routeBucket = this.buckets.get(routeKey);
    if (routeBucket && routeBucket !== target) {
      for (const lane of requestPriorities) {
        for (const pending of routeBucket.pending[lane]) {
          insertQueuedRequest(target.pending[lane], pending);
        }
        routeBucket.pending[lane] = [];
      }
      if (routeBucket.active === 0) {
        this.buckets.delete(routeKey);
      }
    }
    return target;
  }

  recordResponse(routeKey: string, path: string, response: Response, parsed: unknown): void {
    const bucketHeader = readDiscordRateLimitBucket(response);
    const bucket = bucketHeader
      ? this.bindRouteToBucket(routeKey, createBucketKey(bucketHeader, path))
      : this.getBucket(this.routeBuckets.get(routeKey) ?? routeKey);
    const limit = readHeaderNumber(response.headers, "X-RateLimit-Limit");
    if (limit !== undefined) {
      bucket.limit = limit;
    }
    const remaining = readHeaderNumber(response.headers, "X-RateLimit-Remaining");
    if (remaining !== undefined) {
      bucket.remaining = remaining;
    }
    const resetAt = readResetAt(response);
    if (resetAt !== undefined) {
      bucket.resetAt = resetAt;
    }
    if (response.status !== 429) {
      return;
    }
    const retryAfterMs = Math.max(0, readRetryAfter(parsed, response) * 1000);
    const retryAt = resolveRateLimitResetAt(retryAfterMs);
    if (retryAt === undefined) {
      return;
    }
    if (response.headers.get("X-RateLimit-Global") === "true" || isGlobalRateLimit(parsed)) {
      this.globalRateLimitUntil = Math.max(this.globalRateLimitUntil, retryAt);
      return;
    }
    bucket.remaining = 0;
    bucket.resetAt = Math.max(bucket.resetAt, retryAt);
  }

  private getBucketWaitMs(bucket: BucketState<TData>, now: number): number {
    if (bucket.remaining === 0 && bucket.resetAt > now) {
      return bucket.resetAt - now;
    }
    if (bucket.remaining === 0 && bucket.resetAt <= now) {
      bucket.remaining = bucket.limit;
    }
    return 0;
  }

  private scheduleDrain(delayMs = 0): void {
    const timeoutMs = resolveTimerTimeoutMs(delayMs, 0, 0);
    const targetAt = Date.now() + timeoutMs;
    if (this.drainTimer) {
      if (this.drainTimerAt !== undefined && this.drainTimerAt <= targetAt) {
        return;
      }
      clearTimeout(this.drainTimer);
    }
    this.drainTimerAt = targetAt;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.drainTimerAt = undefined;
      this.drainQueues();
    }, timeoutMs);
  }

  private drainQueues(): void {
    while (this.activeWorkers < MAX_CONCURRENT_WORKERS) {
      const next = this.takeNextQueuedRequest();
      if (!next.queued) {
        if (next.waitMs !== undefined && Number.isFinite(next.waitMs)) {
          this.scheduleDrain(next.waitMs);
        }
        break;
      }
      const { bucket, queued } = next;
      if (bucket.remaining !== undefined && bucket.remaining > 0) {
        bucket.remaining -= 1;
      }
      bucket.active += 1;
      this.activeWorkers += 1;
      void this.runQueuedRequest(queued, bucket);
    }
  }

  private takeNextQueuedRequest():
    | { bucket: BucketState<TData>; queued: ScheduledRequest<TData>; waitMs?: never }
    | { bucket?: never; queued?: never; waitMs?: number } {
    const now = Date.now();
    const globalWaitMs = this.globalRateLimitUntil - now;
    if (globalWaitMs > 0 && this.queuedByLane.critical === 0) {
      return this.hasWaitingRequests() ? { waitMs: globalWaitMs } : {};
    }
    for (const [key, bucket] of this.buckets) {
      if (bucket.active !== 0 || countPending(bucket) > 0) {
        continue;
      }
      if (globalWaitMs > 0 && !isInteractionCallback(key)) {
        continue;
      }
      if (bucket.remaining === 0 && bucket.resetAt > now) {
        continue;
      }
      for (const routeKey of bucket.routeKeys) {
        if (this.routeBuckets.get(routeKey) === key) {
          this.routeBuckets.delete(routeKey);
        }
      }
      this.buckets.delete(key);
    }
    let nextDelayMs: number | undefined;
    const buckets = Array.from(this.buckets.values()).filter((bucket) => countPending(bucket) > 0);
    if (buckets.length === 0) {
      return {};
    }
    for (let laneOffset = 0; laneOffset < laneSchedule.length; laneOffset += 1) {
      const lane = laneSchedule[(this.laneCursor + laneOffset) % laneSchedule.length];
      if (!lane || this.queuedByLane[lane] <= 0) {
        continue;
      }
      for (const bucket of buckets) {
        const queue = bucket.pending[lane];
        const queued = queue[0];
        if (!queued || bucket.active > 0) {
          continue;
        }
        const waitMs = Math.max(
          this.getBucketWaitMs(bucket, now),
          (queued.retryAt ?? 0) - now,
          globalWaitMs > 0 && !isInteractionCallback(queued.routeKey) ? globalWaitMs : 0,
        );
        if (waitMs > 0) {
          nextDelayMs = Math.min(nextDelayMs ?? waitMs, waitMs);
          continue;
        }
        queue.shift();
        queued.state = "dispatched";
        this.recordDequeue(lane);
        this.laneCursor = (this.laneCursor + laneOffset + 1) % laneSchedule.length;
        return { bucket, queued };
      }
    }
    return { waitMs: nextDelayMs };
  }

  private async runQueuedRequest(
    queued: ScheduledRequest<TData>,
    bucket: BucketState<TData>,
  ): Promise<void> {
    try {
      queued.resolve(await this.executor(queued));
    } catch (error) {
      if (error instanceof RateLimitError && this.requeueRateLimitedRequest(queued, error)) {
        return;
      }
      queued.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      bucket.active = Math.max(0, bucket.active - 1);
      this.activeWorkers = Math.max(0, this.activeWorkers - 1);
      this.drainQueues();
    }
  }

  private requeueRateLimitedRequest(
    queued: ScheduledRequest<TData>,
    error: RateLimitError,
  ): boolean {
    if (queued.signal?.aborted || queued.retryCount >= MAX_RATE_LIMIT_RETRIES) {
      return false;
    }
    const bucketKey = this.routeBuckets.get(queued.routeKey) ?? queued.routeKey;
    if (isInteractionCallback(queued.routeKey)) {
      queued.retryAt = resolveRateLimitResetAt(error.retryAfter * 1000);
    }
    queued.retryCount += 1;
    queued.state = "queued";
    insertQueuedRequest(this.getBucket(bucketKey).pending[queued.priority], queued);
    this.queuedByLane[queued.priority] += 1;
    return true;
  }
}

function abortReason(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error
    ? reason
    : new DOMException("The operation was aborted.", "AbortError");
}

function isGlobalRateLimit(parsed: unknown): boolean {
  return parsed && typeof parsed === "object" && "global" in parsed
    ? Boolean(parsed.global)
    : false;
}
