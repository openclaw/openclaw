import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  isSubagentCoordinationInputProvenance,
  normalizeInputProvenance,
} from "../sessions/input-provenance.js";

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

/**
 * Returns the run that answers a visible message another session sent with `sessions_send`.
 * Chats hide messages from a chat's own subagents.
 */
export function readSessionSendInputRunId(
  value: unknown,
  isSubagentSession?: (sessionKey: string) => boolean,
): string | undefined {
  const message = asOptionalRecord(value);
  const provenance = normalizeInputProvenance(message?.provenance);
  // Chat display projects these inputs as assistant rows, so the role does not identify them.
  if (provenance?.kind !== "inter_session" || provenance.sourceTool !== "sessions_send") {
    return undefined;
  }
  const source = provenance.sourceSessionKey;
  if (
    message?.display === false ||
    isSubagentCoordinationInputProvenance(provenance) ||
    (source && isSubagentSession?.(source))
  ) {
    return undefined;
  }
  const metadata = asOptionalRecord(message?.["__openclaw"]);
  return resolveAnsweringRunId(metadata, message?.idempotencyKey ?? metadata?.idempotencyKey);
}
