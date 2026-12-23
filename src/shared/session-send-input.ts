import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const USER_TURN_KEY_SUFFIX = ":user";

/**
 * Returns the run that answers a message another session sent with `sessions_send`: the active run
 * the message joined, or the run it started.
 */
export function readSessionSendInputRunId(value: unknown): string | undefined {
  const message = asOptionalRecord(value);
  const provenance = asOptionalRecord(message?.provenance);
  // Chat display projects these inputs as assistant rows, so the role does not identify them.
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return undefined;
  }
  const metadata = asOptionalRecord(message?.["__openclaw"]);
  if (typeof metadata?.steerTargetRunId === "string" && metadata.steerTargetRunId) {
    return metadata.steerTargetRunId;
  }
  const key = message?.idempotencyKey ?? metadata?.idempotencyKey;
  return typeof key === "string" && key.endsWith(USER_TURN_KEY_SUFFIX)
    ? key.slice(0, -USER_TURN_KEY_SUFFIX.length) || undefined
    : undefined;
}
