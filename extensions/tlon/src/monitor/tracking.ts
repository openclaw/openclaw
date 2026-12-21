import { createDedupeCache } from "../../runtime-api.js";

export function createParticipatedThreadTracker() {
  const cache = createDedupeCache({ ttlMs: 0, maxSize: 2_000 });

  return {
    add: (nest: string, parentId: string) => {
      cache.check(`${nest}:${parentId}`);
    },
    has: (nest: string, parentId: string) => {
      const key = `${nest}:${parentId}`;
      if (!cache.peek(key)) {
        return false;
      }
      cache.check(key);
      return true;
    },
  };
}

export function createActiveSnapshotTracker() {
  const processed = new Set<string>();

  return {
    beginSnapshot: (keys: Iterable<string>): ReadonlySet<string> => {
      const active = new Set(keys);
      for (const key of processed) {
        if (!active.has(key)) {
          processed.delete(key);
        }
      }
      return active;
    },
    has: (key: string) => processed.has(key),
    add: (key: string) => processed.add(key),
    addIfAccepted: (key: string, accepted: boolean) => accepted && processed.add(key),
  };
}
