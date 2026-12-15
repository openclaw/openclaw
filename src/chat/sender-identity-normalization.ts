import type { SessionParticipantIdentity } from "../../packages/gateway-protocol/src/schema/session-participant.js";

export type TranscriptSenderIdentity = Extract<
  SessionParticipantIdentity,
  { type: "profile" | "remote" | "observation" }
>;

/** Normalize an already validated identity for transcript attribution. */
export function normalizeTranscriptSenderIdentity(
  value: SessionParticipantIdentity,
): TranscriptSenderIdentity | undefined {
  if (
    (value.type !== "profile" && value.type !== "remote" && value.type !== "observation") ||
    Object.values(value).some((part) => part !== null && (!part.trim() || part.length > 512))
  ) {
    return undefined;
  }
  return { ...value };
}
