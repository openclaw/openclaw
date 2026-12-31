import type {
  SessionProjectionEntry,
  SessionProjectionEvent,
} from "@openclaw/gateway-client/browser";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { chatOutboxDeliveryKey, type ChatComposerScope } from "../../lib/chat/outbox-store.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";

type FailureEvidence = {
  decision: Map<string, boolean>;
  pending: readonly string[];
  memoryRetired?: Set<string>;
};
const chatFailureEvidence = new WeakMap<ChatComposerScope, Map<string, FailureEvidence>>();

export function chatFailureEvidenceForScope(host: ChatComposerScope, scope: StoredChatOutboxScope) {
  return chatFailureEvidence.get(host)?.get(chatOutboxDeliveryKey(host, scope));
}

export function ensureChatFailureEvidence(host: ChatComposerScope, scope: StoredChatOutboxScope) {
  let sessions = chatFailureEvidence.get(host);
  if (!sessions) {
    sessions = new Map();
    chatFailureEvidence.set(host, sessions);
  }
  const key = chatOutboxDeliveryKey(host, scope);
  let evidence = sessions.get(key);
  if (!evidence) {
    evidence = { decision: new Map(), pending: [] };
    sessions.set(key, evidence);
  }
  return evidence;
}

export function forgetEmptyChatFailureEvidence(
  host: ChatComposerScope,
  scope: StoredChatOutboxScope,
  evidence: FailureEvidence,
) {
  if (!evidence.decision.size && !evidence.memoryRetired?.size) {
    chatFailureEvidence.get(host)?.delete(chatOutboxDeliveryKey(host, scope));
  }
}

export function retirePrivateChatFailure(
  host: ChatComposerScope,
  scope: StoredChatOutboxScope,
  runId: string | undefined,
  inline: readonly string[] | undefined,
) {
  if (isIncognitoSessionKey(scope.sessionKey)) {
    retireChatFailureInMemory(host, scope, runId, inline);
  }
}

export function retireChatFailureInMemory(
  host: ChatComposerScope,
  scope: StoredChatOutboxScope,
  runId: string | undefined,
  inline?: readonly string[],
) {
  if (runId || inline?.length) {
    const evidence = ensureChatFailureEvidence(host, scope);
    const retired = (evidence.memoryRetired ??= new Set());
    if (runId) {
      retired.add(runId);
    }
    inline?.forEach((id) => retired.add(id));
  }
}

export function readChatFailureEvidence(
  host: ChatComposerScope,
  sessionKey: string,
  agentId?: string,
) {
  return chatFailureEvidenceForScope(
    host,
    resolveStoredUiConversationIdentity(host, sessionKey, agentId),
  );
}

export function settleChatFailureEvidence(
  host: ChatComposerScope,
  sessionKey: string,
  agentId: string | undefined,
  entries: readonly SessionProjectionEntry[],
  event: SessionProjectionEvent,
) {
  const sessions = chatFailureEvidence.get(host);
  if (!sessions || isIncognitoSessionKey(sessionKey)) {
    return;
  }
  const scope = resolveStoredUiConversationIdentity(host, sessionKey, agentId);
  const key = chatOutboxDeliveryKey(host, scope);
  const evidence = sessions.get(key);
  if (evidence?.pending.length) {
    void retryControlUiImport(() => import("./chat-failure-history-persistence.runtime.ts"))
      .then(({ settleInlineChatFailures }) => {
        if (key === chatOutboxDeliveryKey(host, scope)) {
          settleInlineChatFailures(host, scope, entries, event, evidence.decision);
        }
      })
      .catch(() => {});
  }
}
