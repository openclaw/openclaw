import { isProxy } from "node:util/types";
import { isOwnedTranscriptPayload } from "./transcript-payload-ownership.js";

const MAX_FROZEN_PLAIN_DATA_ADMISSIONS = 256 * 1024;
let deeplyFrozenPlainData = new WeakSet<object>();
let frozenPlainDataAdmissions = 0;

function boundFrozenPlainData(root: object): void {
  // Dead weak keys can leave a large backing table behind. Evict only after the
  // traversal finishes: trusted freezing also uses this set to stop cycles.
  if (frozenPlainDataAdmissions > MAX_FROZEN_PLAIN_DATA_ADMISSIONS) {
    deeplyFrozenPlainData = new WeakSet([root]);
    frozenPlainDataAdmissions = 1;
  }
}

function isPlainDataObject(value: object): boolean {
  if (isProxy(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    prototype === null ||
    prototype === Object.prototype ||
    (Array.isArray(value) && prototype === Array.prototype)
  );
}

function inspectPlainData(value: unknown, freeze: boolean, requireFrozen = true): boolean {
  if (!value || typeof value !== "object") {
    return typeof value !== "function";
  }
  if (deeplyFrozenPlainData.has(value)) {
    return true;
  }
  if (!freeze && requireFrozen && (isProxy(value) || !Object.isFrozen(value))) {
    return false;
  }
  let plain = true;
  const inspected = new Set<object>();
  const pending = [value];
  while (pending.length) {
    const candidate = pending.pop()!;
    if (inspected.has(candidate)) {
      continue;
    }
    if (!isPlainDataObject(candidate)) {
      if (!freeze) {
        return false;
      }
      plain = false;
      continue;
    }
    if (!freeze && requireFrozen && !Object.isFrozen(candidate)) {
      return false;
    }
    inspected.add(candidate);
    // Direct members disprove the container before queued child graphs are inspected.
    for (const key of Reflect.ownKeys(candidate)) {
      const descriptor = Object.getOwnPropertyDescriptor(candidate, key)!;
      const member: unknown = descriptor.value;
      if (!("value" in descriptor) || typeof member === "function") {
        if (!freeze) {
          return false;
        }
        plain = false;
        continue;
      }
      if (member && typeof member === "object" && !deeplyFrozenPlainData.has(member)) {
        pending.push(member);
      }
    }
    if (freeze) {
      Object.freeze(candidate);
    }
  }
  // A cycle is proven only when every reachable member passes, not on a back edge.
  if (plain && (freeze || requireFrozen)) {
    for (const candidate of inspected) {
      deeplyFrozenPlainData.add(candidate);
    }
    frozenPlainDataAdmissions += inspected.size;
    boundFrozenPlainData(value);
  }
  return plain;
}

/** Inspect mutable plain graphs without caching them or reading accessors. */
export function isPlainData(value: unknown): boolean {
  return inspectPlainData(value, false, false);
}

/** Memoized proofs use weak keys and can be evicted without changing graph immutability. */
export function isDeeplyFrozenPlainData(value: unknown): boolean {
  return inspectPlainData(value, false);
}

/** Freeze an owner's cloned JSON snapshot without executing opaque members. */
export function freezeJsonSnapshot<T>(value: T): T {
  inspectPlainData(value, true);
  return value;
}

/** Freeze decoded/internal JSON only; callers own the plain-data guarantee. */
export function freezeTrustedJsonSnapshot<T>(value: T): T {
  return freezeTrustedJson(value, false);
}

/** Seals acyclic transcript JSON. Its owner records only the shareable roots. */
export function freezeTrustedTranscriptJsonTree<T>(value: T): T {
  return freezeTrustedJson(value, true);
}

function freezeTrustedJson<T>(value: T, transcriptTree: boolean): T {
  const known = (candidate: object) =>
    deeplyFrozenPlainData.has(candidate) || (transcriptTree && isOwnedTranscriptPayload(candidate));
  if (!value || typeof value !== "object" || known(value)) {
    return value;
  }
  const pending: object[] = [value];
  if (!transcriptTree) {
    deeplyFrozenPlainData.add(value);
  }
  while (pending.length) {
    const candidate = pending.pop()!;
    Object.freeze(candidate);
    if (!transcriptTree) {
      frozenPlainDataAdmissions++;
    }
    for (const key in candidate) {
      const child: unknown = Reflect.get(candidate, key);
      if (child && typeof child === "object" && !known(child)) {
        if (!transcriptTree) {
          deeplyFrozenPlainData.add(child);
        }
        pending.push(child);
      }
    }
  }
  if (!transcriptTree) {
    boundFrozenPlainData(value);
  }
  return value;
}

/** Reuse a pure projection only while its entire source graph is immutable. */
export function memoizeFrozenPlainDataProjection<T extends object, R>(
  project: (source: T) => R,
): (source: T) => R {
  const projections = new WeakMap<T, R>();
  return (source) => {
    if (projections.has(source)) {
      return projections.get(source)!;
    }
    if (!isOwnedTranscriptPayload(source) && !isDeeplyFrozenPlainData(source)) {
      return project(source);
    }
    const projected = project(source);
    if (projected && typeof projected === "object" && !isOwnedTranscriptPayload(projected)) {
      freezeJsonSnapshot(projected);
    }
    projections.set(source, projected);
    return projected;
  };
}
