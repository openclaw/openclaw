import { findClosedRecordings } from "../../lib/chat/outbox-payload-store.runtime.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
import { captureOutboxPayloadOwner } from "./outbox-payloads.ts";

export async function restoreSavedRecordings(
  host: ChatHistoryHost,
  history: Pick<ChatHistoryResult, "inputReceipts" | "pendingInputs">,
) {
  if (!host.currentSessionId || typeof indexedDB === "undefined") {
    return;
  }
  const admission = captureChatOutboxAdmission(host, host.sessionKey);
  if (!admission.owner || isIncognitoComposerScope(host, admission.scope)) {
    return;
  }
  const connection = captureChatConnectionOwner(host);
  const owns = captureOutboxPayloadOwner(host, admission.scope);
  const current = () =>
    connection() &&
    owns() &&
    storedChatOutboxScopeKey(captureChatOutboxAdmission(host, host.sessionKey).scope) ===
      storedChatOutboxScopeKey(admission.scope);
  const selection = await findClosedRecordings(
    { gatewayOwner: admission.gatewayOwner, recoveryScope: admission.owner },
    admission.scope,
  );
  if (selection && current()) {
    const { restoreRecordingSelection } = await import("./saved-recordings.runtime.ts");
    if (current()) {
      await restoreRecordingSelection(host, history, admission, selection, current);
    }
  }
}
