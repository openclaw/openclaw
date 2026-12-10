import { isDeepStrictEqual } from "node:util";
import { raceWithTimeout } from "@openclaw/retry";
import { retainCurrentWorkerNativeSection } from "@openclaw/worker-runtime/worker";
import { sleepWithAbort } from "../../infra/backoff.js";
import { toErrorObject } from "../../infra/errors.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { isRecoverableOAuthRefreshFailure } from "../../shared/oauth-refresh-outcome.js";
import {
  evaluateStoredCredentialEligibility,
  hasUsableOAuthCredential,
} from "./credential-state.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
  isOAuthRefreshFence,
  isPendingOAuthRefreshFence,
} from "./oauth-refresh-marker.js";
import { isSafeOAuthOwnerRefreshResult, isSafeOAuthPostClaimSettlement } from "./oauth-shared.js";
import type { AuthProfileCredential, OAuthCredential } from "./types.js";

/** Full structural equality for compare-and-swap of persisted OAuth credentials. */
export function isExactOAuthCredential(
  current: AuthProfileCredential | undefined,
  expected: OAuthCredential,
): boolean {
  return current?.type === "oauth" && isDeepStrictEqual(current, expected);
}

type SerializedOAuthRefreshBackend = {
  withLock<T>(fn: (current: string | undefined) => { result: T; next?: string }): T | Promise<T>;
};

type SerializedOAuthRefreshResult = {
  apiKey: string;
  credential: OAuthCredential;
};

type SerializedOAuthRefreshCandidate<TData> =
  | { kind: "unavailable" }
  | { kind: "observe"; generation: OAuthCredential }
  | { kind: "use"; credential: OAuthCredential; data: TData }
  | { kind: "claimable"; credential: OAuthCredential };

type SerializedOAuthRefreshClaim<TData> =
  | { kind: "unavailable" }
  | { kind: "observe"; generation: OAuthCredential }
  | { kind: "use"; credential: OAuthCredential; data: TData }
  | {
      kind: "claimed";
      credential: OAuthCredential;
      fence: OAuthCredential;
      data: TData;
      nextData: TData;
    };

function hasUnexpiredOAuthCredential(credential: OAuthCredential | undefined): boolean {
  return hasUsableOAuthCredential(credential, { refreshMarginMs: 0 });
}

function createOAuthRefreshTimeoutError(label: string, timeoutMs: number): Error {
  return new Error(`OAuth refresh call "${label}" exceeded hard timeout (${timeoutMs}ms)`);
}

/**
 * Observe one durable refresh claim without retaining a process-local owner.
 * Reads happen between bounded sleeps, so no store lock spans the wait.
 */
export async function observeOAuthRefreshFenceSettlement<TSnapshot, TResult>(params: {
  label: string;
  timeoutMs: number;
  signal?: AbortSignal;
  read: () => TSnapshot | Promise<TSnapshot>;
  isPending: (snapshot: TSnapshot) => boolean;
  resolve: (snapshot: TSnapshot) => Promise<TResult | null>;
}): Promise<TResult | null> {
  const deadline = performance.now() + params.timeoutMs;
  while (true) {
    params.signal?.throwIfAborted();
    const snapshot = await observeOAuthRefreshSettlementBeforeDeadline(
      params.label,
      params.timeoutMs,
      deadline,
      Promise.resolve().then(() => params.read()),
      params.signal,
    );
    params.signal?.throwIfAborted();
    if (!params.isPending(snapshot)) {
      return await params.resolve(snapshot);
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      throw createOAuthRefreshTimeoutError(params.label, params.timeoutMs);
    }
    // Preserve a positive fractional remainder so polling yields until the deadline.
    await sleepWithAbort(Math.min(25, Math.ceil(remainingMs)), params.signal);
  }
}

/** Normalize provider-default serialized OAuth data into an owned profile credential. */
export function normalizeOAuthRefreshCredential(
  credential:
    | {
        type: "oauth";
        access: string;
        refresh: string;
        expires: number;
        provider?: unknown;
      }
    | undefined,
  fallbackProvider: string,
): OAuthCredential | undefined {
  if (!credential) {
    return undefined;
  }
  return {
    ...credential,
    type: "oauth",
    provider:
      typeof credential.provider === "string" && credential.provider.trim()
        ? credential.provider
        : fallbackProvider,
  };
}

type SerializedOAuthRefreshParams<TData> = {
  backend: SerializedOAuthRefreshBackend;
  provider: string;
  profileId: string;
  label: string;
  timeoutMs: number;
  parse: (current: string | undefined) => TData;
  serialize: (data: TData) => string;
  readCredential: (data: TData) => OAuthCredential | undefined;
  writeCredential: (data: TData, credential: OAuthCredential) => TData;
  canRefresh: (credential: OAuthCredential) => Promise<boolean>;
  refresh: (
    credential: OAuthCredential,
    data: TData,
  ) => Promise<SerializedOAuthRefreshResult | null>;
  resolve: (credential: OAuthCredential) => Promise<SerializedOAuthRefreshResult | null>;
  /** Publish only after the caller validates the snapshot against its current owner. */
  commit: (data: TData) => void | Promise<void>;
};

/**
 * Run the durable fence protocol for provider-keyed serialized stores.
 * Backend locks cover only exact-CAS reads and writes; provider callbacks run outside them.
 */
export function refreshSerializedOAuthCredential<TData>(
  params: SerializedOAuthRefreshParams<TData>,
): Promise<SerializedOAuthRefreshResult | null> {
  // Claim preparation can outlive a catalog observer before there is a settlement to retain.
  return trackAsyncWork(() => runSerializedOAuthRefresh(params));
}

async function runSerializedOAuthRefresh<TData>(
  params: SerializedOAuthRefreshParams<TData>,
): Promise<SerializedOAuthRefreshResult | null> {
  const selectCandidate = (
    data: TData,
    credential: OAuthCredential | undefined,
  ): SerializedOAuthRefreshCandidate<TData> => {
    if (!credential || credential.provider !== params.provider) {
      return { kind: "unavailable" };
    }
    if (isOAuthRefreshFence(credential)) {
      return isPendingOAuthRefreshFence(credential)
        ? { kind: "observe", generation: credential }
        : { kind: "unavailable" };
    }
    if (evaluateStoredCredentialEligibility({ credential }).reasonCode === "expired") {
      return { kind: "unavailable" };
    }
    return hasUnexpiredOAuthCredential(credential)
      ? { kind: "use", credential, data }
      : { kind: "claimable", credential };
  };
  const observeFence = async (generation: OAuthCredential) =>
    await observeOAuthRefreshFenceSettlement({
      label: params.label,
      timeoutMs: params.timeoutMs,
      read: () =>
        params.backend.withLock((current) => {
          const data = params.parse(current);
          return { result: { credential: params.readCredential(data), data } };
        }),
      isPending: ({ credential }) =>
        credential?.provider === generation.provider && isPendingOAuthRefreshFence(credential),
      resolve: async ({ credential, data }) => {
        if (!isSafeOAuthPostClaimSettlement(generation, credential)) {
          return null;
        }
        await params.commit(data);
        return await params.resolve(credential);
      },
    });

  const candidate = await params.backend.withLock<SerializedOAuthRefreshCandidate<TData>>(
    (current) => {
      const data = params.parse(current);
      return { result: selectCandidate(data, params.readCredential(data)) };
    },
  );
  if (candidate.kind === "unavailable") {
    return null;
  }
  if (candidate.kind === "observe") {
    return await observeFence(candidate.generation);
  }
  if (candidate.kind === "use") {
    await params.commit(candidate.data);
    return await params.resolve(candidate.credential);
  }
  if (!(await params.canRefresh(candidate.credential))) {
    return null;
  }

  let releaseNativeSection: (() => void) | undefined;
  let settlement: Promise<SerializedOAuthRefreshResult | null> | undefined;
  try {
    const claim = await params.backend.withLock<SerializedOAuthRefreshClaim<TData>>((current) => {
      const data = params.parse(current);
      const credential = params.readCredential(data);
      if (!credential || credential.provider !== params.provider) {
        return { result: { kind: "unavailable" } };
      }
      if (!isExactOAuthCredential(credential, candidate.credential)) {
        const currentCandidate = selectCandidate(data, credential);
        return {
          result:
            currentCandidate.kind === "claimable" ? { kind: "unavailable" } : currentCandidate,
        };
      }
      const fence = createOAuthRefreshFence({ profileId: params.profileId, credential });
      // Acquire before returning a write: cancellation closes native admission atomically.
      releaseNativeSection = retainCurrentWorkerNativeSection();
      const nextData = params.writeCredential(data, fence);
      return {
        result: { kind: "claimed", credential, fence, data, nextData },
        next: params.serialize(nextData),
      };
    });
    if (claim.kind === "unavailable") {
      return null;
    }
    if (claim.kind === "observe") {
      return await observeFence(claim.generation);
    }
    if (claim.kind === "use") {
      await params.commit(claim.data);
      return await params.resolve(claim.credential);
    }
    const markFailed = async (restore: boolean) => {
      const failed = await params.backend.withLock<TData | null>((current) => {
        const data = params.parse(current);
        const authoritative = params.readCredential(data);
        if (!isExactOAuthCredential(authoritative, claim.fence)) {
          return { result: null };
        }
        const nextData = params.writeCredential(
          data,
          restore ? claim.credential : createFailedOAuthRefreshFence(claim.fence),
        );
        return { result: nextData, next: params.serialize(nextData) };
      });
      if (failed) {
        await params.commit(failed);
      }
    };

    const settleFailure = async (failure?: {
      error: unknown;
      providerSettled?: true;
    }): Promise<null> => {
      const normalizedInitiatingError = failure
        ? toErrorObject(failure.error, "OAuth refresh failed")
        : undefined;
      try {
        await markFailed(
          failure?.providerSettled === true && isRecoverableOAuthRefreshFailure(failure.error),
        );
      } catch (cleanupError) {
        const normalizedCleanupError = toErrorObject(
          cleanupError,
          "OAuth refresh terminal fencing failed",
        );
        if (!normalizedInitiatingError) {
          throw normalizedCleanupError;
        }
        // oxlint-disable-next-line preserve-caught-error -- errors retains cleanupError; cause must remain the initiating failure.
        throw new AggregateError(
          [normalizedInitiatingError, normalizedCleanupError],
          "OAuth refresh failed and terminal fencing could not be completed.",
          { cause: normalizedInitiatingError },
        );
      }
      if (normalizedInitiatingError) {
        throw normalizedInitiatingError;
      }
      return null;
    };

    try {
      await params.commit(claim.nextData);
    } catch (error) {
      return await settleFailure({ error });
    }

    settlement = trackAsyncWork(async () => {
      let refreshed: SerializedOAuthRefreshResult | null;
      try {
        refreshed = await params.refresh(claim.credential, claim.data);
      } catch (error) {
        return settleFailure({ error, providerSettled: true });
      }
      if (!refreshed) {
        return settleFailure();
      }
      try {
        if (!hasUnexpiredOAuthCredential(refreshed.credential)) {
          throw new Error("OAuth refresh returned an unusable credential");
        }
        if (!isSafeOAuthOwnerRefreshResult(claim.credential, refreshed.credential)) {
          throw new Error("OAuth refresh returned credentials for a different OAuth account");
        }
        const settled = await params.backend.withLock<{
          credential: OAuthCredential;
          data: TData;
          persisted: boolean;
        } | null>((current) => {
          const data = params.parse(current);
          const authoritative = params.readCredential(data);
          if (isExactOAuthCredential(authoritative, claim.fence)) {
            const nextData = params.writeCredential(data, refreshed.credential);
            return {
              result: { credential: refreshed.credential, data: nextData, persisted: true },
              next: params.serialize(nextData),
            };
          }
          return {
            result: isSafeOAuthPostClaimSettlement(claim.credential, authoritative)
              ? { credential: authoritative, data, persisted: false }
              : null,
          };
        });
        if (!settled) {
          throw new Error("OAuth credential owner changed before refresh completed");
        }
        await params.commit(settled.data);
        return settled.persisted ? refreshed : await params.resolve(settled.credential);
      } catch (error) {
        return settleFailure({ error });
      }
    });
    const finish = () => releaseNativeSection?.();
    void settlement.then(finish, finish);
    return await observeOAuthRefreshSettlement(params.label, params.timeoutMs, settlement);
  } finally {
    // A failed claim or publication still owns cleanup until it has rolled back or fenced.
    if (!settlement) {
      releaseNativeSection?.();
    }
  }
}

/** Observe a refresh owner without canceling its durable settlement after timeout. */
export async function observeOAuthRefreshSettlement<T>(
  label: string,
  timeoutMs: number,
  settlement: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return await observeOAuthRefreshSettlementBeforeDeadline(
    label,
    timeoutMs,
    performance.now() + timeoutMs,
    settlement,
    signal,
  );
}

async function observeOAuthRefreshSettlementBeforeDeadline<T>(
  label: string,
  timeoutMs: number,
  deadline: number,
  settlement: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return await raceWithTimeout(
    () =>
      settlement.finally(() => {
        if (performance.now() >= deadline) {
          throw createOAuthRefreshTimeoutError(label, timeoutMs);
        }
      }),
    // performance.now() is fractional; rounding down can expire before the deadline.
    Math.max(0, Math.ceil(deadline - performance.now())),
    () => {
      throw createOAuthRefreshTimeoutError(label, timeoutMs);
    },
    { signal },
  );
}
