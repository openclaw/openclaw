import type { SessionsPatchParams } from "../../packages/gateway-protocol/src/index.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions.js";
export function createPreferenceApplier(patch: SessionsPatchParams, next: SessionEntry) {
  return function applyNormalizedPreference<
    Key extends keyof SessionEntry & keyof SessionsPatchParams,
  >(
    key: Key,
    normalize: (raw: NonNullable<SessionsPatchParams[Key]>) => SessionEntry[Key] | undefined,
    error: string,
  ): string | undefined {
    const raw = patch[key];
    if (raw === null) {
      delete next[key];
    } else if (raw !== undefined) {
      const value = normalize(raw);
      if (value === undefined) {
        return error;
      }
      next[key] = value;
    }
    return undefined;
  };
}
