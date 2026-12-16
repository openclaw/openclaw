import {
  publishTranscriptUpdate,
  rewriteTranscriptMessageAtAnchor,
  withTranscriptWriteSequence,
} from "../config/sessions/session-accessor.js";
import { isUserMessage } from "../sessions/user-turn-transcript.message.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";

export async function confirmDictationReceipt(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  runId: string;
  storePath: string;
}) {
  const { runId, ...scope } = params;
  const key = buildRunUserTurnIdempotencyKey(runId);
  const anchor = await withTranscriptWriteSequence(scope, async (transcript) => {
    const facts = await transcript.readMessageFacts({
      idempotencyKeys: [key],
      activeBranchOnly: true,
    });
    return facts.anchorsByIdempotencyKey.get(key);
  });
  if (!anchor) {
    return;
  }
  const result = await rewriteTranscriptMessageAtAnchor(anchor, (message) => {
    if (
      !isUserMessage(message) ||
      message.idempotencyKey !== key ||
      message["__openclaw"]?.dictationAudioSent
    ) {
      return undefined;
    }
    return { ...message, __openclaw: { ...message["__openclaw"], dictationAudioSent: true } };
  });
  if (result) {
    await publishTranscriptUpdate(anchor, {
      message: result.message,
      messageId: anchor.entryId,
      messageSeq: anchor.activeMessagePosition + 1,
    });
  }
}
