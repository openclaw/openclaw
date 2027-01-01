import { admitReplyTurn } from "../../../auto-reply/reply/reply-turn-admission.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.sqlite-entry.js";

export async function admitRequesterTurnForTest(sessionKey: string, storePath: string) {
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    { sessionId: "requester-session", updatedAt: 1 },
  );
  const admitted = await admitReplyTurn({
    agentId: "main",
    sessionKey,
    sessionId: "requester-session",
    storePath,
    kind: "visible",
    resetTriggered: false,
  });
  if (admitted.status !== "owned") {
    throw new Error("Requester did not acquire its turn");
  }
  return admitted;
}
