import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

export function normalizePluginPolicyId(id: string): string {
  return normalizeOptionalLowercaseString(id) ?? "";
}
