import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

const USER_TURN_KEY_SUFFIX = ":user";

/** Returns the run that answers a prompt: the active run it joined, or the run it started. */
export function resolveAnsweringRunId(
  metadata: Record<string, unknown> | undefined,
  key: unknown = metadata?.idempotencyKey,
): string | undefined {
  return (
    normalizeOptionalString(metadata?.steerTargetRunId) ??
    (typeof key === "string" && key.endsWith(USER_TURN_KEY_SUFFIX)
      ? normalizeOptionalString(key.slice(0, -USER_TURN_KEY_SUFFIX.length))
      : undefined)
  );
}
