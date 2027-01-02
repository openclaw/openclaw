import { isSessionParticipantIdentity } from "../../../../packages/gateway-protocol/src/compiled/sender-identity.js";
import {
  normalizeTranscriptSenderIdentity,
  type TranscriptSenderIdentity,
} from "../../../../src/chat/sender-identity-normalization.js";

export function readTranscriptSenderIdentity(value: unknown): TranscriptSenderIdentity | undefined {
  return isSessionParticipantIdentity(value) ? normalizeTranscriptSenderIdentity(value) : undefined;
}
