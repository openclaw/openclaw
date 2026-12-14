import { getBrowserRequestScope } from "./request-scope.js";
import type { InFlightTargetEntry, ProfileRuntimeState } from "./server-context.types.js";
import { resolveBrowserSessionKey } from "./session-tab-identity.js";
import {
  registerSessionStickyTargetMap,
  unregisterSessionStickyTargetMap,
} from "./session-tab-process-state.js";

export function resolveSelectionSessionKey(explicitSessionKey?: string): string | undefined {
  return resolveBrowserSessionKey(explicitSessionKey ?? getBrowserRequestScope()?.sessionKey);
}

export function getStickyTargetId(
  runtime: ProfileRuntimeState,
  sessionKey?: string,
): string | undefined {
  if (sessionKey) {
    return runtime.lastTargetIdBySession?.get(sessionKey);
  }
  return runtime.lastTargetId ?? undefined;
}

export function setStickyTargetId(
  runtime: ProfileRuntimeState,
  targetId: string,
  sessionKey?: string,
): void {
  if (sessionKey) {
    const bySession = runtime.lastTargetIdBySession ?? new Map<string, string>();
    bySession.set(sessionKey, targetId);
    runtime.lastTargetIdBySession = bySession;
    registerSessionStickyTargetMap(bySession);
    return;
  }
  runtime.lastTargetId = targetId;
}

export function retireStickyTargetId(runtime: ProfileRuntimeState, targetId: string): void {
  if (runtime.lastTargetId === targetId) {
    runtime.lastTargetId = null;
  }
  const bySession = runtime.lastTargetIdBySession;
  if (bySession) {
    for (const [key, value] of bySession.entries()) {
      if (value === targetId) {
        bySession.delete(key);
      }
    }
    if (bySession.size === 0) {
      unregisterSessionStickyTargetMap(bySession);
    }
  }
  const inFlight = runtime.inFlightTargetsByToken;
  if (inFlight) {
    for (const [token, entry] of inFlight.entries()) {
      if (entry.targetId === targetId) {
        inFlight.delete(token);
      }
    }
  }
}

export function migrateStickyTargetId(
  runtime: ProfileRuntimeState,
  oldTargetId: string,
  newTargetId: string,
): void {
  if (runtime.lastTargetId === oldTargetId) {
    runtime.lastTargetId = newTargetId;
  }
  const bySession = runtime.lastTargetIdBySession;
  if (bySession) {
    for (const [key, value] of bySession.entries()) {
      if (value === oldTargetId) {
        bySession.set(key, newTargetId);
      }
    }
  }
  const inFlight = runtime.inFlightTargetsByToken;
  if (inFlight) {
    for (const entry of inFlight.values()) {
      if (entry.targetId === oldTargetId) {
        entry.targetId = newTargetId;
      }
    }
  }
}

export function clearStickyTargets(runtime: ProfileRuntimeState): void {
  runtime.lastTargetId = null;
  runtime.lastTargetIdBySession?.clear();
  unregisterSessionStickyTargetMap(runtime.lastTargetIdBySession);
  runtime.inFlightTargetsByToken?.clear();
}

export function listOtherSessionStickyTargetIds(
  runtime: ProfileRuntimeState,
  sessionKey: string,
): Set<string> {
  const otherTargetIds = new Set<string>();
  const bySession = runtime.lastTargetIdBySession;
  if (!bySession) {
    return otherTargetIds;
  }
  for (const [key, value] of bySession.entries()) {
    if (key !== sessionKey && value) {
      otherTargetIds.add(value);
    }
  }
  return otherTargetIds;
}

export function beginInFlightTargetOpen(
  runtime: ProfileRuntimeState,
  sessionKey?: string,
): () => void {
  const inFlight = runtime.inFlightTargetsByToken ?? new Map<symbol, InFlightTargetEntry>();
  runtime.inFlightTargetsByToken = inFlight;
  const createToken = Symbol("openTabCreate");
  let resolveCreated!: () => void;
  const created = new Promise<void>((resolve) => {
    resolveCreated = resolve;
  });
  inFlight.set(createToken, {
    ...(sessionKey ? { sessionKey } : {}),
    created,
  });
  let finished = false;
  return () => {
    if (finished) {
      return;
    }
    finished = true;
    inFlight.delete(createToken);
    resolveCreated();
  };
}

export function claimInFlightTargetId(
  runtime: ProfileRuntimeState,
  token: symbol,
  targetId: string,
  sessionKey?: string,
): void {
  const trimmed = targetId.trim();
  if (!trimmed) {
    return;
  }
  const inFlight = runtime.inFlightTargetsByToken ?? new Map<symbol, InFlightTargetEntry>();
  runtime.inFlightTargetsByToken = inFlight;
  inFlight.set(token, {
    targetId: trimmed,
    ...(sessionKey ? { sessionKey } : {}),
  });
}

export function releaseInFlightTargetId(runtime: ProfileRuntimeState, token: symbol): void {
  runtime.inFlightTargetsByToken?.delete(token);
}

export function listOtherSessionInFlightTargetIds(
  runtime: ProfileRuntimeState,
  sessionKey: string,
): Set<string> {
  const otherTargetIds = new Set<string>();
  const inFlight = runtime.inFlightTargetsByToken;
  if (!inFlight) {
    return otherTargetIds;
  }
  for (const entry of inFlight.values()) {
    if (entry.targetId && entry.sessionKey !== sessionKey) {
      otherTargetIds.add(entry.targetId);
    }
  }
  return otherTargetIds;
}

export async function waitForOtherInFlightTargetCreations(
  runtime: ProfileRuntimeState,
  sessionKey: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let waited = false;
  for (;;) {
    signal?.throwIfAborted();
    const pending: Promise<void>[] = [];
    for (const entry of runtime.inFlightTargetsByToken?.values() ?? []) {
      if (entry.created && entry.sessionKey !== sessionKey) {
        pending.push(entry.created);
      }
    }
    if (pending.length === 0) {
      return waited;
    }
    waited = true;
    if (signal) {
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([Promise.allSettled(pending), abortPromise]);
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    } else {
      await Promise.allSettled(pending);
    }
  }
}
