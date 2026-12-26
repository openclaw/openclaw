import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";

const MAX_REMEMBERED_ELEMENTS = 10_000;

export type AssignSnapshotRef = (prefix: string, identity?: readonly unknown[]) => string;

const refsByElement = new Map<string, string>();
let lastRefNumber = 0;

export function createSnapshotRefAssigner(documentIdentity?: string): AssignSnapshotRef {
  const assigned = new Set<string>();
  return (prefix, identity) => {
    const key =
      documentIdentity && identity && JSON.stringify([documentIdentity, prefix, ...identity]);
    const known = key ? refsByElement.get(key) : undefined;
    const ref = known && !assigned.has(known) ? known : `${prefix}${++lastRefNumber}`;
    assigned.add(ref);
    if (key) {
      refsByElement.delete(key);
      refsByElement.set(key, ref);
      pruneMapToMaxSize(refsByElement, MAX_REMEMBERED_ELEMENTS);
    }
    return ref;
  };
}
