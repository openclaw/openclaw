import type {
  SessionProjectionEntry,
  SessionProjectionEvent,
} from "@openclaw/gateway-client/browser";
import { chatOutboxDeliveryKey, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";

type FailureEvidence = {
  decision: Map<string, boolean>;
  pending: readonly string[];
  settle: (entries: readonly SessionProjectionEntry[], event: SessionProjectionEvent) => void;
};
export const chatFailureEvidence = new WeakMap<object, Map<string, FailureEvidence>>();

export function readChatFailureEvidence(
  host: ChatComposerScope,
  sessionKey: string,
  agentId?: string,
) {
  return chatFailureEvidence
    .get(host)
    ?.get(chatOutboxDeliveryKey(host, resolveUiConversationIdentity(host, sessionKey, agentId)));
}
