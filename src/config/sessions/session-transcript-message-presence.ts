import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import { captureSessionActorTranscriptRead } from "./session-actor-transcript-read.js";
import { withSessionTranscriptReadSource } from "./session-transcript-read-source.js";

export function hasSessionTranscriptMessage(scope: SessionTranscriptReadScope): Promise<boolean> {
  const memory = captureSessionActorTranscriptRead(scope);
  if (memory) {
    if (memory.missing) {
      memory.assertCurrent();
      return Promise.resolve(false);
    }
    return memory.read("session.history.message-presence", {});
  }
  return withSessionTranscriptReadSource(scope, async (source) => {
    const present = await source.owner.readMessagePresence({
      scope: source.scope,
      expectedIdentity: source.expectedIdentity,
    });
    source.assertCurrent();
    return present;
  });
}
