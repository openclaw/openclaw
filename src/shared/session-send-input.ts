import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const USER_TURN_KEY_SUFFIX = ":user";

/** Returns the run started by a message that another session sent with `sessions_send`. */
export function readSessionSendInputRunId(value: unknown): string | undefined {
  const message = asOptionalRecord(value);
  const provenance = asOptionalRecord(message?.provenance);
  // Chat display projects these inputs as assistant rows, so the role does not identify them.
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return undefined;
  }
  const key = message?.idempotencyKey ?? asOptionalRecord(message?.["__openclaw"])?.idempotencyKey;
  return typeof key === "string" && key.endsWith(USER_TURN_KEY_SUFFIX)
    ? key.slice(0, -USER_TURN_KEY_SUFFIX.length) || undefined
    : undefined;
}
