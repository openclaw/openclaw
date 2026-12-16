import type { OpenClawConfig } from "../config/config.js";
import {
  publishTranscriptUpdate,
  rewriteTranscriptMessageAtAnchor,
  withTranscriptWriteSequence,
} from "../config/sessions/session-accessor.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import { isUserMessage } from "../sessions/user-turn-transcript.message.js";
import { buildRunUserTurnIdempotencyKey } from "../sessions/user-turn-transcript.metadata.js";

export async function confirmDictationReceipt(params: {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  runId: string;
  cfg: OpenClawConfig;
}) {
  const { sessionKey, sessionId, agentId, runId, cfg } = params;
  const key = buildRunUserTurnIdempotencyKey(runId);
  const storePath = resolveSessionStorePathForScope({ sessionKey, agentId }, cfg);
  const anchor = await withTranscriptWriteSequence(
    { sessionKey, sessionId, agentId, storePath },
    async (transcript) => {
      const facts = await transcript.readMessageFacts({
        idempotencyKeys: [key],
        activeBranchOnly: true,
      });
      return facts.anchorsByIdempotencyKey.get(key);
    },
  );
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
