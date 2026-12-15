import { normalizeSortedUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";

export function normalizePluginIdScope(ids?: readonly unknown[]): string[] | undefined {
  return ids === undefined ? undefined : normalizeSortedUniqueTrimmedStringList(ids);
}

export function hasExplicitPluginIdScope(ids?: readonly string[]): boolean {
  return ids !== undefined;
}

export function hasNonEmptyPluginIdScope(ids?: readonly string[]): boolean {
  return ids !== undefined && ids.length > 0;
}

export function createPluginIdScopeSet(ids?: readonly string[]): ReadonlySet<string> | null {
  if (ids === undefined) {
    return null;
  }
  return new Set(ids);
}

export function serializePluginIdScope(ids?: readonly string[]): string {
  return ids === undefined ? "__unscoped__" : JSON.stringify(ids);
}
