import { MAX_HUMAN_MENTIONS } from "../../packages/gateway-protocol/src/index.js";

export type MentionCommittedInput = {
  sourceId: string;
  committedSource: { generation: string; sequence: number; timestamp: number };
  sessionKey: string;
  agentId?: string;
  sessionId: string;
  messageId: string;
  senderProfileId: string;
  recipientProfileIds: readonly string[];
  excerpt?: string;
  /** Selected UTF-16 spans in `excerpt`; the first span per recipient centers its preview. */
  mentionSpans?: readonly { profileId: string; start: number; end: number }[];
};

export function hasValidMentionReferences(input: MentionCommittedInput): boolean {
  const references = [
    input.sourceId,
    input.sessionId,
    input.messageId,
    input.senderProfileId,
    ...input.recipientProfileIds,
  ];
  return (
    input.recipientProfileIds.length <= MAX_HUMAN_MENTIONS &&
    (!input.mentionSpans ||
      (input.mentionSpans.length <= MAX_HUMAN_MENTIONS &&
        input.mentionSpans.every(
          (s) =>
            Number.isSafeInteger(s.start) &&
            Number.isSafeInteger(s.end) &&
            s.start >= 0 &&
            s.start < s.end &&
            s.end <= (input.excerpt?.length ?? 0),
        ))) &&
    input.sessionKey.length <= 512 &&
    references.every((value) => Boolean(value) && value.length <= 256)
  );
}
