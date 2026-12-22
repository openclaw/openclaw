import type { InternalSessionEntry } from "./types.js";

/** Project sandbox authority only from the admitted incarnation. Missing authority is not an unrestricted session. */
export function projectSessionSandboxAdmission(
  entry: InternalSessionEntry | undefined,
  sessionId: string,
) {
  if (!entry || entry.sessionId !== sessionId) {
    return undefined;
  }
  return { sandbox: entry.sandbox };
}
