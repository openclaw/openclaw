import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { listen } from "../../lib/reactive/listener.ts";

export type SessionSnapshotInvalidationReason = "cache-eviction";

export type SnapshotInvalidation =
  | { sessionKey: string; scopePrefix?: undefined; reason?: SessionSnapshotInvalidationReason }
  | { sessionKey?: undefined; scopePrefix: string; reason?: SessionSnapshotInvalidationReason }
  | { sessionKey?: undefined; scopePrefix?: undefined; reason?: undefined };

type SnapshotInvalidationListener = (invalidation: SnapshotInvalidation) => void | Promise<void>;

export function sidebarSnapshotInvalidationMatches(
  sidebarKey: string,
  { sessionKey, scopePrefix, reason }: SnapshotInvalidation,
): boolean {
  if (sessionKey && reason === "cache-eviction") {
    return false;
  }
  if (!sessionKey) {
    return !scopePrefix || sidebarKey.startsWith(scopePrefix);
  }
  return sessionKey === sidebarKey;
}

export function sidebarSnapshotDeletedSessionKey(
  sidebarKey: string,
  { sessionKey, reason }: SnapshotInvalidation,
): string | undefined {
  if (!sessionKey || reason) {
    return undefined;
  }
  const separator = sessionKey.indexOf("\u0000");
  const key = sessionKey.slice(separator + 1);
  return sessionKey.startsWith("scope:[") &&
    separator >= 0 &&
    !key.startsWith("sidebar:") &&
    sidebarKey.startsWith(sessionKey.slice(0, separator + 1))
    ? key
    : undefined;
}

const SNAPSHOT_INVALIDATION_STORAGE_KEY = "openclaw.control.chatSnapshots.invalidate.v1";
const SCOPE_EVICTION_KEY = "openclaw.control.chatSnapshots.evict.v1";
const invalidationListeners = new Set<SnapshotInvalidationListener>();
export let snapshotStoreGeneration = 0;

function notifySnapshotInvalidation(invalidation: SnapshotInvalidation): Promise<void> {
  if (!invalidation.sessionKey && !invalidation.scopePrefix) {
    snapshotStoreGeneration += 1;
  }
  return Promise.all(
    [...invalidationListeners].map((listener) => Promise.resolve(listener(invalidation))),
  ).then(() => undefined);
}

function parseSnapshotInvalidation(value: string, evict: boolean): SnapshotInvalidation {
  try {
    const parsed = asNullableObjectRecord(JSON.parse(value));
    if (typeof parsed?.scopePrefix === "string" && parsed.scopePrefix.startsWith("scope:[")) {
      return { scopePrefix: parsed.scopePrefix, reason: evict ? "cache-eviction" : undefined };
    }
    if (typeof parsed?.sessionKey === "string" && parsed.sessionKey) {
      return {
        sessionKey: parsed.sessionKey,
        ...("reason" in parsed && parsed.reason === "cache-eviction"
          ? { reason: "cache-eviction" as const }
          : {}),
      };
    }
  } catch {}
  // Counter values from older tabs carried no scope, so they still retire every snapshot.
  return {};
}

export function publishSnapshotInvalidation(invalidation: SnapshotInvalidation): Promise<void> {
  const notified = notifySnapshotInvalidation(invalidation);
  try {
    const key =
      invalidation.scopePrefix && invalidation.reason
        ? SCOPE_EVICTION_KEY
        : SNAPSHOT_INVALIDATION_STORAGE_KEY;
    localStorage.setItem(key, JSON.stringify(invalidation));
    localStorage.removeItem(key);
  } catch {}
  return notified;
}

export function subscribeSnapshotInvalidation(listener: SnapshotInvalidationListener): () => void {
  invalidationListeners.add(listener);
  return () => invalidationListeners.delete(listener);
}

// Cross-tab invalidation belongs to the module lifetime, independently of mounted pages.
if (typeof window !== "undefined") {
  listen(window, "storage", (event) => {
    const evict = event.key === SCOPE_EVICTION_KEY;
    if ((evict || event.key === SNAPSHOT_INVALIDATION_STORAGE_KEY) && event.newValue !== null) {
      void notifySnapshotInvalidation(parseSnapshotInvalidation(event.newValue, evict)).catch(
        (error: unknown) => {
          console.error("[chat-snapshot-cache] cross-tab invalidation failed", error);
        },
      );
    }
  });
}
