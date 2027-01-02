import { createAsyncLock } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  resolveDateTimestampMs,
  resolveExpiresAtMsFromDurationMs,
  resolveNonNegativeIntegerOption,
} from "../../packages/normalization-core/src/number-coercion.js";
import { computeBackoffSchedule } from "../../packages/retry/src/index.js";
import { formatExactMediaSize, isMediaSizeLimitError } from "../media/store.shared.js";
import { runTasksWithConcurrency } from "../utils/run-with-concurrency.js";
import { sleep } from "../utils/sleep.js";
import { collectErrorGraphCandidates, extractErrorCode } from "./errors.js";
import {
  isOutboundDeliveryError,
  isPlatformMessageNotDispatchedError,
  isPlatformMessageRejectedError,
  PlatformMessageNotDispatchedError,
} from "./outbound/deliver-types.js";
import { getRetryAttemptErrors } from "./retry-attempt-errors.js";

const RECOVERY_BACKOFF_MS: readonly number[] = [5_000, 25_000, 120_000, 600_000];
const RECOVERY_REPLAY_SPACING_MS = 250;

const PRE_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETDOWN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ETIMEDOUT",
]);
const TRANSPORT_ERROR_CODE_RE =
  /^(?:E(?:AI_|CONN|NET|HOST|ADDR|PIPE|TIMEDOUT|SOCKET)|UND_ERR_|ERR_(?:NETWORK|HTTP2|QUIC|TLS|SSL))/;
const UNPROVEN_ERROR_BRANCH = "unproven delivery error branch";

export type DeliveryRecoverySummary = {
  recovered: number;
  failed: number;
  skippedMaxRetries: number;
  deferredBackoff: number;
};

export type DeliveryRecoveryDrainDecision = {
  match: boolean;
  bypassBackoff?: boolean;
};

type ActiveDeliveryRecoveryClaimResult<T> =
  | { status: "claimed"; value: T }
  | { status: "claimed-by-other-owner" };

type DeliveryRecoveryEntry = {
  id: string;
  enqueuedAt: number;
  retryCount: number;
  lastAttemptAt?: number;
  availableAt?: number;
  connectionRetryAt?: number;
};

type DeliveryRecoveryScanOptions<T extends DeliveryRecoveryEntry> = {
  entries: readonly T[];
  loadEntry: (id: string) => Promise<T | null>;
  onEntry: (entry: T) => Promise<"continue" | "stop" | void>;
  deadlineMs?: number;
  onDeadlineExceeded?: () => void;
  onClaimConflict?: (entry: T) => void;
  onMissingEntry?: (entry: T) => void;
  laneKey?: (entry: T) => string;
};

export function createEmptyDeliveryRecoverySummary(): DeliveryRecoverySummary {
  return { recovered: 0, failed: 0, skippedMaxRetries: 0, deferredBackoff: 0 };
}

export function resolveDeliveryRecoveryDeadlineMs(maxRecoveryMs: number | undefined): number {
  const durationMs = resolveNonNegativeIntegerOption(maxRecoveryMs, 60_000);
  if (durationMs <= 0) {
    return resolveDateTimestampMs(Date.now());
  }
  return resolveExpiresAtMsFromDurationMs(durationMs) ?? resolveDateTimestampMs(Date.now());
}

export function isDeliveryRecoveryRetryEligible(
  entry: DeliveryRecoveryEntry,
  now: number,
): { eligible: true } | { eligible: false; remainingBackoffMs: number } {
  const availableAt = Math.max(entry.availableAt ?? 0, entry.connectionRetryAt ?? 0);
  if (now < availableAt) {
    return { eligible: false, remainingBackoffMs: availableAt - now };
  }
  const backoff = computeBackoffMs(entry.retryCount);
  if (backoff <= 0 || (entry.retryCount === 0 && entry.lastAttemptAt === undefined)) {
    return { eligible: true };
  }
  const lastAttemptAt = entry.lastAttemptAt;
  const baseAttemptAt =
    typeof lastAttemptAt === "number" && Number.isFinite(lastAttemptAt) && lastAttemptAt > 0
      ? lastAttemptAt
      : entry.enqueuedAt;
  const remainingBackoffMs = baseAttemptAt + backoff - now;
  return remainingBackoffMs > 0 ? { eligible: false, remainingBackoffMs } : { eligible: true };
}

function preserveProofBranches(branches: readonly unknown[] | undefined): unknown[] {
  return branches?.map((branch) => branch ?? UNPROVEN_ERROR_BRANCH) ?? [];
}

function isProvenPreConnectCandidate(candidate: unknown): boolean {
  const code = extractErrorCode(candidate)?.trim().toUpperCase();
  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_DNS_RESOLVE_FAILED") {
    return true;
  }
  if (!code || !PRE_CONNECT_ERROR_CODES.has(code) || !candidate || typeof candidate !== "object") {
    return false;
  }
  const syscall = (candidate as { syscall?: unknown }).syscall;
  return syscall === "connect" || syscall === "getaddrinfo";
}

function nestedErrorCandidates(current: Record<string, unknown>): unknown[] {
  const retryAttempts = getRetryAttemptErrors(current);
  const retryBranches = preserveProofBranches(retryAttempts);
  if (
    isPlatformMessageNotDispatchedError(current) ||
    isMediaSizeLimitError(current) ||
    isProvenPreConnectCandidate(current)
  ) {
    return retryBranches;
  }
  const nested = [current.cause, current.original, current.error, current.reason];
  const nestedObjects = nested.filter(
    (candidate) => candidate !== null && typeof candidate === "object",
  );
  const aggregateBranches = Array.isArray(current.errors)
    ? preserveProofBranches(current.errors)
    : [];
  return [...retryBranches, ...aggregateBranches, ...nestedObjects];
}

function hasDeliveryNotSentProof(
  candidates: readonly unknown[],
  waitFor?: "retryWhenConnected" | "retryAfterReview",
): boolean {
  let foundNotSentProof = false;
  for (const candidate of candidates) {
    if (isOutboundDeliveryError(candidate) && candidate.sentBeforeError) {
      return false;
    }
    const code = extractErrorCode(candidate)?.trim().toUpperCase();
    if (
      isPlatformMessageNotDispatchedError(candidate) ||
      isMediaSizeLimitError(candidate) ||
      isProvenPreConnectCandidate(candidate)
    ) {
      if (waitFor && !(isPlatformMessageNotDispatchedError(candidate) && candidate[waitFor])) {
        return false;
      }
      foundNotSentProof = true;
      continue;
    }
    const nested =
      candidate && typeof candidate === "object"
        ? nestedErrorCandidates(candidate as Record<string, unknown>)
        : [];
    const isPreConnectAggregateSummary =
      candidate !== null &&
      typeof candidate === "object" &&
      Array.isArray((candidate as { errors?: unknown }).errors) &&
      code !== undefined &&
      PRE_CONNECT_ERROR_CODES.has(code);
    if (
      nested.length === 0 ||
      (code &&
        !isPreConnectAggregateSummary &&
        (PRE_CONNECT_ERROR_CODES.has(code) || TRANSPORT_ERROR_CODE_RE.test(code)))
    ) {
      return false;
    }
  }
  return foundNotSentProof;
}

export function isProvenDeliveryNotSentError(err: unknown): boolean {
  return hasDeliveryNotSentProof(collectErrorGraphCandidates(err, nestedErrorCandidates));
}

export function isDeliveryDeferred(
  err: unknown,
  waitFor: "retryWhenConnected" | "retryAfterReview",
): boolean {
  const candidates = collectErrorGraphCandidates(err, nestedErrorCandidates);
  return hasDeliveryNotSentProof(candidates, waitFor) && !candidates.some(isSendEvidence);
}

export function isAmbiguousDeliveryTransportError(error: unknown): boolean {
  const candidates = collectErrorGraphCandidates(error, nestedErrorCandidates);
  if (
    hasDeliveryNotSentProof(candidates) ||
    candidates.some(
      (candidate) =>
        isRecord(candidate) &&
        ((Array.isArray(candidate.results) && candidate.results.length > 0) ||
          candidate.visibleReplySent === true ||
          (isRecord(candidate.deliveryResult) &&
            (candidate.deliveryResult.visibleReplySent === true ||
              (Array.isArray(candidate.deliveryResult.messageIds) &&
                candidate.deliveryResult.messageIds.length > 0)))),
    )
  ) {
    return false;
  }
  return candidates.some((candidate) => {
    const code = extractErrorCode(candidate)?.trim().toUpperCase();
    return code !== undefined && TRANSPORT_ERROR_CODE_RE.test(code);
  });
}

export function findPlatformMessageRejectedError(
  err: unknown,
): (PlatformMessageNotDispatchedError & { readonly retryable: false }) | undefined {
  const candidates = collectErrorGraphCandidates(err, nestedErrorCandidates);
  const rejected = candidates.find(isPlatformMessageRejectedError);
  if (rejected) {
    return rejected;
  }
  const size =
    hasDeliveryNotSentProof(candidates) && !candidates.some(isSendEvidence)
      ? candidates.find(isMediaSizeLimitError)
      : undefined;
  const rejection = size
    ? new PlatformMessageNotDispatchedError(
        `Media exceeds ${formatExactMediaSize(size.maxBytes)} limit`,
        { cause: size, retryable: false },
      )
    : undefined;
  return isPlatformMessageRejectedError(rejection) ? rejection : undefined;
}

export function resolveDeliveryNotSentRetryability(err: unknown): boolean | undefined {
  return deliveryNotSentRetryability(err, true);
}

function deliveryNotSentRetryability(err: unknown, requireMarker: boolean): boolean | undefined {
  const candidates = collectErrorGraphCandidates(err, nestedErrorCandidates);
  if (
    (requireMarker &&
      !candidates.some(
        (candidate) =>
          isPlatformMessageNotDispatchedError(candidate) || isMediaSizeLimitError(candidate),
      )) ||
    !hasDeliveryNotSentProof(candidates) ||
    candidates.some(isSendEvidence)
  ) {
    return undefined;
  }
  return !candidates.some(
    (candidate) => isPlatformMessageRejectedError(candidate) || isMediaSizeLimitError(candidate),
  );
}

function isSendEvidence(candidate: unknown): boolean {
  return (
    isRecord(candidate) &&
    (candidate.sentBeforeError === true ||
      candidate.visibleReplySent === true ||
      (isRecord(candidate.deliveryResult) && candidate.deliveryResult.visibleReplySent === true))
  );
}

export function hasDeliverySendEvidence(err: unknown): boolean {
  return collectErrorGraphCandidates(err, nestedErrorCandidates).some(isSendEvidence);
}

export function isRetryableDeliveryNotSentError(err: unknown): boolean {
  return deliveryNotSentRetryability(err, false) ?? false;
}

export function isDeliveryRecoveryOwnedRetry(err: unknown): boolean {
  return collectErrorGraphCandidates(err, nestedErrorCandidates).some(
    (candidate) => isOutboundDeliveryError(candidate) && candidate.queueCustody === "held",
  );
}

export function computeBackoffMs(retryCount: number): number {
  return computeBackoffSchedule(RECOVERY_BACKOFF_MS, retryCount);
}

export function getErrnoCode(err: unknown): string | null {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : null;
}

function createRecoveryReplayPacer() {
  let lastReplayStartedAt = 0;
  const withLock = createAsyncLock();

  return (deadlineMs?: number): Promise<"ready" | "deadline-exceeded"> =>
    withLock(async () => {
      const now = Date.now();
      if (deadlineMs !== undefined && now >= deadlineMs) {
        return "deadline-exceeded";
      }
      const elapsedMs = now - lastReplayStartedAt;
      const waitMs = elapsedMs < 0 ? 0 : Math.max(0, RECOVERY_REPLAY_SPACING_MS - elapsedMs);
      if (waitMs > 0) {
        const remainingBudgetMs = deadlineMs === undefined ? waitMs : Math.max(0, deadlineMs - now);
        await sleep(Math.min(waitMs, remainingBudgetMs));
      }
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        return "deadline-exceeded";
      }
      lastReplayStartedAt = Date.now();
      return "ready";
    });
}

function createRecoveryClaim(limit = Number.POSITIVE_INFINITY) {
  const activeEntries = new Set<string>();
  return async <Result>(
    entryId: string,
    run: () => Promise<Result>,
  ): Promise<ActiveDeliveryRecoveryClaimResult<Result>> => {
    if (activeEntries.has(entryId) || activeEntries.size >= limit) {
      return { status: "claimed-by-other-owner" };
    }
    activeEntries.add(entryId);
    try {
      return { status: "claimed", value: await run() };
    } finally {
      activeEntries.delete(entryId);
    }
  };
}

export function createDeliveryRecoveryCoordinator<T extends DeliveryRecoveryEntry>(scheduling?: {
  maxConcurrentLanes: number;
  shouldInspect?: (entry: T, now: number) => boolean;
}) {
  const withClaim = createRecoveryClaim();
  const withDrainClaim = createRecoveryClaim();
  const withLaneClaim = createRecoveryClaim(scheduling?.maxConcurrentLanes);

  return {
    withClaim,

    async withDrain(drainKey: string, run: () => Promise<void>): Promise<boolean> {
      return (await withDrainClaim(drainKey, run)).status === "claimed";
    },

    async scan(options: DeliveryRecoveryScanOptions<T>): Promise<void> {
      const scanStartedAt = Date.now();
      let stopped = false;
      const scanEntries = async (entries: readonly T[]) => {
        for (const entry of entries) {
          if (stopped) {
            break;
          }
          if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
            stopped = true;
            options.onDeadlineExceeded?.();
            break;
          }

          if (scheduling?.shouldInspect?.(entry, scanStartedAt) === false) {
            options.onClaimConflict?.(entry);
            continue;
          }
          const claim = await withClaim(entry.id, async () => {
            const current = await options.loadEntry(entry.id);
            if (!current) {
              options.onMissingEntry?.(entry);
              return "continue" as const;
            }
            return (await options.onEntry(current)) ?? "continue";
          });
          if (claim.status === "claimed-by-other-owner") {
            options.onClaimConflict?.(entry);
            continue;
          }
          if (claim.value === "stop") {
            stopped = true;
            break;
          }
        }
      };
      const sorted = options.entries.toSorted((a, b) => a.enqueuedAt - b.enqueuedAt);
      if (!scheduling) {
        await scanEntries(sorted);
        return;
      }
      const lanes = new Map<string, T[]>();
      for (const entry of sorted) {
        const key = options.laneKey?.(entry) ?? "default";
        const lane = lanes.get(key);
        if (lane) {
          lane.push(entry);
        } else {
          lanes.set(key, [entry]);
        }
      }
      const result = await runTasksWithConcurrency({
        limit: scheduling.maxConcurrentLanes,
        errorMode: "stop",
        onTaskError: () => {
          stopped = true;
        },
        tasks: Array.from(
          lanes,
          ([key, entries]) =>
            () =>
              withLaneClaim(key, () => scanEntries(entries)),
        ),
      });
      if (result.hasError) {
        throw result.firstError;
      }
    },

    waitForReplay: createRecoveryReplayPacer(),
  };
}
