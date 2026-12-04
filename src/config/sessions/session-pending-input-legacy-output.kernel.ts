import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  appendSelectedTranscriptReportInTransaction,
  prepareCustomTranscriptReport,
  prepareTranscriptReportSelection,
} from "./session-accessor.sqlite-transcript-reports.kernel.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import type { PendingInputMutation } from "./session-pending-input-operations.types.js";
import {
  isOwedExecOutputForRetirement,
  isMissingOwedExecRequester,
  parseSessionPendingInputMessage,
} from "./session-pending-input-value.js";
import type { SessionPendingInputRow } from "./session-pending-input.types.js";

/** The pending-input owner retires this receipt and appends its display report in one transaction. */
export function appendLegacyOwedOutputInTransaction(
  database: OpenClawAgentDatabase,
  input: Extract<PendingInputMutation, { kind: "finish" }>,
  row: SessionPendingInputRow | undefined,
): boolean {
  const expected = input.legacyOwedOutput;
  if (!expected) {
    return false;
  }
  const entry = readSessionEntryRow(database, input.sessionKey)?.entry;
  if (
    !entry ||
    entry.sessionId !== input.sessionId ||
    (entry.lifecycleRevision ?? null) !== expected.expectedLifecycleRevision ||
    !row ||
    row.input_id !== input.inputId ||
    input.disposition !== "cancelled" ||
    input.endCause !== "restart-unrecoverable"
  ) {
    throw new SessionPendingInputCustodyError(
      "Legacy output lost its original conversation or input",
    );
  }
  const message = parseSessionPendingInputMessage(row.message_json);
  if (
    !isOwedExecOutputForRetirement(message) ||
    typeof message.content !== "string" ||
    !isMissingOwedExecRequester(
      asOptionalRecord(asOptionalRecord(message)?.originFacts)?.operatorSource,
    ) ||
    row.origin_source_json !== null
  ) {
    throw new SessionPendingInputCustodyError("Pending input is not legacy owed output");
  }
  const resolved = {
    agentId: database.agentId,
    path: database.path,
    sessionKey: input.sessionKey,
    sessionId: input.sessionId,
  };
  const customType = `legacy-owed-exec-result:${row.input_id}`;
  const selection = prepareTranscriptReportSelection(database, resolved, {
    kind: "custom",
    customTypes: [customType],
  });
  if (selection.latest) {
    return false;
  }
  if (row.state !== "queued" || row.consumed_event_id !== null) {
    throw new SessionPendingInputCustodyError("Legacy output input was already retired");
  }
  appendSelectedTranscriptReportInTransaction(
    database,
    resolved,
    selection.appendParentId,
    prepareCustomTranscriptReport(
      {
        customType,
        content: `Command output recovered after restart. The original requester could not be restored, so this output was saved without starting another turn.\n\n${message.content}`,
        display: true,
        excludeFromContext: true,
        details: { inputId: row.input_id, source: "legacy-exec-output" },
      },
      selection.appendParentId,
    ),
  );
  return true;
}
