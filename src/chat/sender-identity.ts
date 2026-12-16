import { isSessionParticipantIdentity } from "../../packages/gateway-protocol/src/schema/session-participant.js";
import {
  normalizeTranscriptSenderIdentity,
  type TranscriptSenderIdentity,
} from "./sender-identity-normalization.js";

export type { TranscriptSenderIdentity };

/** Transcript attribution uses the closed product vocabulary, never raw-id inference. */
export function readTranscriptSenderIdentity(value: unknown): TranscriptSenderIdentity | undefined {
  return isSessionParticipantIdentity(value) ? normalizeTranscriptSenderIdentity(value) : undefined;
}
