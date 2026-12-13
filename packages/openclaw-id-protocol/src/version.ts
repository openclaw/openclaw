export const PROTOCOL_STATUS = "v1-draft";

export const SUPPORTED_STATEMENT_VERSIONS = [1] as const;

export type StatementVersion = (typeof SUPPORTED_STATEMENT_VERSIONS)[number];

export const STATEMENT_VERSION: StatementVersion = 1;

export const SUPPORTED_DESCRIPTOR_VERSIONS = [1] as const;

export type DescriptorVersion = (typeof SUPPORTED_DESCRIPTOR_VERSIONS)[number];

export type VersionCheck<V extends number> =
  | { kind: "supported"; version: V }
  | { kind: "unsupported"; version: number }
  | { kind: "malformed" };

export function checkVersion<V extends number>(
  value: unknown,
  supported: readonly V[],
): VersionCheck<V> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return { kind: "malformed" };
  }
  // SAFETY: widening the literal tuple to number only for the membership test.
  if ((supported as readonly number[]).includes(value)) {
    // SAFETY: `value` is a member of `supported`, checked on the line above.
    return { kind: "supported", version: value as V };
  }
  return { kind: "unsupported", version: value };
}

/**
 * Result of {@link selectVersion}. `update_required`: the Gateway only accepts versions newer
 * than this build implements. `gateway_outdated`: it only accepts versions older than this
 * build still implements.
 */
export type VersionSelection<V extends number> =
  | { ok: true; version: V }
  | { ok: false; code: "update_required" | "gateway_outdated" };

export function selectVersion<V extends number>(
  advertised: readonly number[],
  local: readonly V[],
): VersionSelection<V> {
  const shared = local.filter((version) => advertised.includes(version));
  if (shared.length > 0) {
    // SAFETY: the maximum of `shared` is one of its members, all taken from `local`.
    return { ok: true, version: Math.max(...shared) as V };
  }
  return {
    ok: false,
    code: Math.max(...advertised) > Math.max(...local) ? "update_required" : "gateway_outdated",
  };
}
