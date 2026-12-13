import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";

export function resolveBaseHashParam(params: unknown): string | null {
  return normalizeNullableString((params as { baseHash?: unknown })?.baseHash);
}
