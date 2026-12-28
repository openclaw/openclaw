import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { OpenClawConfig } from "./types.js";

const MANAGED_CONFIG_UNSET_PATHS = [["plugins", "installs"]] as const;
const WRITE_PRUNED_OBJECT = Symbol("write-pruned-object");
const WRITE_PRUNED_ARRAY_ENTRY = Symbol("write-pruned-array-entry");

function hasPrunedArrayEntry(value: unknown, prunedContainers: WeakSet<object>): boolean {
  return typeof value === "object" && value !== null && prunedContainers.has(value);
}

function unsetPathForWriteAt(
  value: unknown,
  pathSegments: string[],
  depth: number,
  prunedContainers: WeakSet<object>,
): unknown {
  if (depth >= pathSegments.length) {
    return value;
  }
  const segment = expectDefined(pathSegments[depth], "path segments entry at depth");
  const isLeaf = depth === pathSegments.length - 1;

  if (Array.isArray(value)) {
    const index = parseConfigPathArrayIndex(segment);
    if (index === undefined || index >= value.length || value[index] === WRITE_PRUNED_ARRAY_ENTRY) {
      return value;
    }
    const child = isLeaf
      ? WRITE_PRUNED_OBJECT
      : unsetPathForWriteAt(value[index], pathSegments, depth + 1, prunedContainers);
    if (Object.is(child, value[index])) {
      return value;
    }
    const next = value.slice();
    if (child === WRITE_PRUNED_OBJECT) {
      next[index] = WRITE_PRUNED_ARRAY_ENTRY;
      prunedContainers.add(next);
    } else {
      next[index] = child;
      if (prunedContainers.has(value) || hasPrunedArrayEntry(child, prunedContainers)) {
        prunedContainers.add(next);
      }
    }
    return next;
  }

  if (isBlockedObjectKey(segment) || !isRecord(value) || !Object.hasOwn(value, segment)) {
    return value;
  }
  const child = isLeaf
    ? WRITE_PRUNED_OBJECT
    : unsetPathForWriteAt(value[segment], pathSegments, depth + 1, prunedContainers);
  if (Object.is(child, value[segment])) {
    return value;
  }
  const next: Record<string, unknown> = { ...value };
  if (child === WRITE_PRUNED_OBJECT) {
    delete next[segment];
  } else {
    next[segment] = child;
  }
  if (Object.keys(next).length === 0) {
    return WRITE_PRUNED_OBJECT;
  }
  if (prunedContainers.has(value) || hasPrunedArrayEntry(child, prunedContainers)) {
    prunedContainers.add(next);
  }
  return next;
}

function compactPrunedArrayEntries(value: unknown, prunedContainers: WeakSet<object>): unknown {
  if (!hasPrunedArrayEntry(value, prunedContainers)) {
    return value;
  }
  if (Array.isArray(value)) {
    const compacted: unknown[] = [];
    let writeIndex = 0;
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) {
        writeIndex += 1;
        continue;
      }
      const entry = value[i];
      if (entry === WRITE_PRUNED_ARRAY_ENTRY) {
        continue;
      }
      compacted[writeIndex] = compactPrunedArrayEntries(entry, prunedContainers);
      writeIndex += 1;
    }
    compacted.length = writeIndex;
    return compacted;
  }
  if (!isRecord(value)) {
    return value;
  }
  let next: Record<string, unknown> | undefined;
  for (const key of Object.keys(value)) {
    const entry = value[key];
    const compacted = compactPrunedArrayEntries(entry, prunedContainers);
    if (!Object.is(compacted, entry)) {
      next ??= { ...value };
      next[key] = compacted;
    }
  }
  return next ?? value;
}

export function applyUnsetPathsForWrite(
  root: OpenClawConfig,
  unsetPaths: readonly string[][] | undefined,
): OpenClawConfig;
export function applyUnsetPathsForWrite(
  root: unknown,
  unsetPaths: readonly string[][] | undefined,
): unknown;
export function applyUnsetPathsForWrite(
  root: unknown,
  unsetPaths: readonly string[][] | undefined,
): unknown {
  let next = root;
  const prunedContainers = new WeakSet<object>();
  for (const unsetPath of unsetPaths ?? []) {
    if (!Array.isArray(unsetPath) || unsetPath.length === 0) {
      continue;
    }
    const unsetResult = unsetPathForWriteAt(next, unsetPath, 0, prunedContainers);
    if (unsetResult === WRITE_PRUNED_OBJECT) {
      next = {};
    } else if (isRecord(unsetResult)) {
      next = unsetResult;
    }
  }
  return compactPrunedArrayEntries(next, prunedContainers);
}

export function resolveManagedUnsetPathsForWrite(
  unsetPaths: readonly string[][] | undefined,
): string[][] {
  const next: string[][] = [];
  for (const managedPath of MANAGED_CONFIG_UNSET_PATHS) {
    next.push(Array.from(managedPath));
  }
  for (const unsetPath of unsetPaths ?? []) {
    if (!Array.isArray(unsetPath) || unsetPath.length === 0) {
      continue;
    }
    if (next.some((existing) => isDeepStrictEqual(existing, unsetPath))) {
      continue;
    }
    next.push([...unsetPath]);
  }
  return next;
}
