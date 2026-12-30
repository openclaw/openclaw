import type { SessionTranscriptReadScope } from "../../../../src/config/sessions/session-accessor.types.js";
import { captureSessionActorStorageOwner } from "../../../../src/config/sessions/session-actor-storage-binding.js";
import { getAsyncWorkSignal } from "../../../../src/shared/async-work-scope.js";
import { IncognitoSessionSyncAccessError } from "../../../../src/state/incognito-session-error.js";

export function assertBoundIncognitoMemorySyncAccess(
  scope: Pick<SessionTranscriptReadScope, "agentId" | "env" | "storePath" | "sessionKey">,
  method: string,
  replacement: string,
) {
  if (captureMemoryOwner(scope)) {
    throw new IncognitoSessionSyncAccessError(method, replacement);
  }
}

export function captureMemoryOwner(
  scope: Pick<SessionTranscriptReadScope, "agentId" | "env" | "storePath" | "sessionKey">,
) {
  const signal = getAsyncWorkSignal();
  const assertCurrent = () => signal?.throwIfAborted();
  return captureSessionActorStorageOwner(scope, { assertCurrent, authorize: assertCurrent });
}
