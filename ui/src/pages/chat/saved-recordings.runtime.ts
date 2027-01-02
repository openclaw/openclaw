import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import {
  recoverClosedRecordings,
  type ClosedRecordings,
} from "../../lib/chat/recording-recovery.runtime.ts";
import {
  currentRecordingTarget,
  recordingTarget,
  saveRecording,
} from "../../lib/chat/recording-target.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";

export async function restoreRecordingSelection(
  host: ChatHistoryHost,
  history: Pick<ChatHistoryResult, "inputReceipts" | "pendingInputs">,
  admission: ReturnType<typeof captureChatOutboxAdmission>,
  selection: ClosedRecordings,
  current: () => boolean,
) {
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
  const recovered = await recoverClosedRecordings(selection, current, known, accepted);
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
