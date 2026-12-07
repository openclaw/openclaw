import { getBrowserRequestScope } from "./request-scope.js";
import type { ProfileRuntimeState } from "./server-context.types.js";
import { resolveBrowserSessionKey } from "./session-tab-identity.js";

/** Resolve the canonical session key that owns implicit tab selection for this call. */
export function resolveSelectionSessionKey(explicitSessionKey?: string): string | undefined {
  return resolveBrowserSessionKey(explicitSessionKey ?? getBrowserRequestScope()?.sessionKey);
}

/** Read the sticky implicit target for either a session-bound caller or a profile-level caller. */
export function getStickyTargetId(
  runtime: ProfileRuntimeState,
  sessionKey?: string,
): string | undefined {
  if (sessionKey) {
    return runtime.lastTargetIdBySession?.get(sessionKey);
  }
  return runtime.lastTargetId ?? undefined;
}

/** Record the sticky implicit target in the caller's own scope without cross-session leakage. */
export function setStickyTargetId(
  runtime: ProfileRuntimeState,
  targetId: string,
  sessionKey?: string,
): void {
  if (sessionKey) {
    const bySession = runtime.lastTargetIdBySession ?? new Map<string, string>();
    bySession.set(sessionKey, targetId);
    runtime.lastTargetIdBySession = bySession;
    return;
  }
  runtime.lastTargetId = targetId;
}

/** Retire a closed or evicted target from both profile-level and session-scoped sticky maps. */
export function retireStickyTargetId(runtime: ProfileRuntimeState, targetId: string): void {
  if (runtime.lastTargetId === targetId) {
    runtime.lastTargetId = null;
  }
  const bySession = runtime.lastTargetIdBySession;
  if (!bySession) {
    return;
  }
  for (const [key, value] of bySession.entries()) {
    if (value === targetId) {
      bySession.delete(key);
    }
  }
}

/** Follow a confident replacement tab across both profile-level and session-scoped sticky maps. */
export function migrateStickyTargetId(
  runtime: ProfileRuntimeState,
  oldTargetId: string,
  newTargetId: string,
): void {
  if (runtime.lastTargetId === oldTargetId) {
    runtime.lastTargetId = newTargetId;
  }
  const bySession = runtime.lastTargetIdBySession;
  if (!bySession) {
    return;
  }
  for (const [key, value] of bySession.entries()) {
    if (value === oldTargetId) {
      bySession.set(key, newTargetId);
    }
  }
}

/** Clear all sticky implicit targets when a profile runtime is reset or removed. */
export function clearStickyTargets(runtime: ProfileRuntimeState): void {
  runtime.lastTargetId = null;
  runtime.lastTargetIdBySession?.clear();
}

/** Collect target IDs currently pinned as sticky implicit targets by other sessions. */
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
