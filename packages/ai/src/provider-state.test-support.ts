import { PROVIDER_STATE_SCOPE } from "./provider-types.js";
import { claimConversationProviderState } from "./session-resources.js";

export function writerState(sessionId: string) {
  return { [PROVIDER_STATE_SCOPE]: claimConversationProviderState(sessionId) };
}
