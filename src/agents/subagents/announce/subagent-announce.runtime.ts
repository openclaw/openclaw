import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { callGateway as GatewayCaller } from "../../../gateway/call.js";
import { bindGatewayLifecycleRequest } from "../../../gateway/server-lifecycle-runtime-context.js";
import {
  readSessionMessagesWithSourceAsync,
  type SessionTranscriptReadScope,
} from "../../../gateway/session-transcript-readers.js";
import { iterateSessionTranscriptSourcePages } from "../../../gateway/session-transcript-source-pages.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { resolveSubagentChildAgentId } from "../registry/subagent-child-owner-match.js";
import { withSubagentSessionSource } from "../spawn/subagent-session-source.js";
export { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
export { getRuntimeConfig } from "../../../config/config.js";
export { resolveSessionStorePathCore } from "../../../config/sessions.js";

export async function readSubagentSessionEntry(
  storePath: string,
  sessionKey: string,
  explicitAgentId?: string,
) {
  const agentId = resolveSubagentChildAgentId({
    childSessionKey: sessionKey,
    childAgentId: explicitAgentId,
  });
  if (!agentId) {
    return undefined;
  }
  return withSubagentSessionSource({ agentId, storePath, sessionKey }, async (source) =>
    source
      ? source.actor.snapshot(source.authority)?.entry
      : isIncognitoSessionKey(sessionKey)
        ? undefined
        : readSessionEntryReadOnlyInWorker({ storePath, sessionKey, agentId }),
  );
}
export const callSubagentLifecycleGateway: typeof GatewayCaller = (request) =>
  bindGatewayLifecycleRequest()(request);
export { readSessionMessagesAsync } from "../../../gateway/session-transcript-readers.js";

export function readCollectorTranscriptPages(scope: SessionTranscriptReadScope) {
  return iterateSessionTranscriptSourcePages(readSessionMessagesWithSourceAsync, scope);
}
