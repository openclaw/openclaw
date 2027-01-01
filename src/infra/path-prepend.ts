import path from "node:path";
import {
  normalizeStringEntries,
  normalizeUniqueStringEntries,
  normalizeUniqueTrimmedStringList,
} from "@openclaw/normalization-core/string-normalization";

export function findPathKey(env: Record<string, string | undefined>): string {
  if ("PATH" in env) {
    return "PATH";
  }
  return Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
}

export function normalizePathPrepend(entries?: string[]) {
  return normalizeUniqueTrimmedStringList(entries);
}

export function mergePathPrepend(existing: string | undefined, prepend: string[]) {
  if (prepend.length === 0) {
    return existing;
  }
  return normalizeUniqueStringEntries([...prepend, ...(existing ?? "").split(path.delimiter)]).join(
    path.delimiter,
  );
}

export function removePathPrepend(
  existing: string | undefined,
  prepend: string[],
): string | undefined {
  if (!existing || prepend.length === 0) {
    return existing;
  }

  const prependEntries = new Set<string>(normalizeStringEntries(prepend));

  const remaining = normalizeStringEntries(existing.split(path.delimiter)).filter(
    (part) => !prependEntries.has(part),
  );

  return remaining.join(path.delimiter);
}

export function applyPathPrepend(
  env: Record<string, string | undefined>,
  prepend: string[] | undefined,
) {
  if (!Array.isArray(prepend) || prepend.length === 0) {
    return;
  }
  const pathKey = findPathKey(env);
  const merged = mergePathPrepend(env[pathKey], prepend);
  if (merged) {
    env[pathKey] = merged;
  }
}
