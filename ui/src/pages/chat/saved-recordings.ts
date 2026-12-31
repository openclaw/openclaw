import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { recoverClosedRecordings } from "../../lib/chat/outbox-payload-store.runtime.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import {
  currentRecordingTarget,
  recordingTarget,
  saveRecording,
} from "../../lib/chat/recording-target.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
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
  const known = (id: string) => host.chatQueue.some((item) => item.id === id);
  const accepted = (runId: string) =>
    history.inputReceipts?.some((r) => r.runId === runId && r.state === "consumed") ||
    history.pendingInputs?.items.some((r) => r.runId === runId) ||
    host.chatMessages.some((message) => {
      const row = asOptionalRecord(message);
      const meta = asOptionalRecord(row?.["__openclaw"]);
      return (
        row?.role === "user" &&
        meta?.kind !== "pending-send" &&
        (meta?.runId === runId || (meta?.idempotencyKey ?? row.idempotencyKey) === `${runId}:user`)
      );
    });
  const recovered = await recoverClosedRecordings(
    { gatewayOwner: admission.gatewayOwner, recoveryScope: admission.owner },
    admission.scope,
    current,
    known,
    accepted,
  );
  for (const item of recovered) {
    if (!current()) {
      return;
    }
    const target = recordingTarget(item.attachments);
    if (
      !target ||
      known(item.id) ||
      host.chatQueue.some((entry) => entry.sendRunId === item.sendRunId)
    ) {
      continue;
    }
    const saved = saveRecording(
      item,
      item.savedRecording !== "local" && currentRecordingTarget(host, target) ? "send" : "local",
    );
    chatOutboxOwner(host).admit(host, admission, saved);
  }
}
