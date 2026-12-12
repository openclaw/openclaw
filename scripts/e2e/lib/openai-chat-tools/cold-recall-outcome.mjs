import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

function messageText(message) {
  return (
    typeof message?.content === "string"
      ? message.content
      : (Array.isArray(message?.content) ? message.content : [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
  ).trim();
}

export function assertColdRecallOutcome({
  fixture,
  runId,
  completed,
  beforeHistory,
  history,
  afterHistory,
}) {
  const selected = history.messages?.findLast((row) => row.role === "assistant");
  const selectedText = messageText(selected);
  const prefixRestored = isDeepStrictEqual(
    afterHistory.slice(0, fixture.rows.length),
    fixture.rows,
  );
  const appended = afterHistory.length > fixture.rows.length;
  if (completed.runId === runId && selectedText === fixture.nonce && prefixRestored && appended) {
    return;
  }

  const event = (row) => (row.event_json === null ? {} : JSON.parse(row.event_json));
  const seeded = fixture.rows.map(event).findLast((row) => row.message?.role === "assistant");
  const seededText = messageText(seeded?.message);
  const textKind = (text) =>
    !text
      ? "empty"
      : text === fixture.nonce
        ? "nonce"
        : text === seededText
          ? "seeded-ack"
          : "other";
  const lastSeedSeq = fixture.rows.at(-1).seq;
  const selectedId = selected?.["__openclaw"]?.id;
  function durableSnapshot(rows) {
    const tail = rows.filter((row) => row.seq > lastSeedSeq);
    const candidates = tail.flatMap((row) => {
      const record = event(row);
      const message = record.message;
      const text = messageText(message);
      const toolTurn =
        message?.stopReason === "toolUse" ||
        (Array.isArray(message?.content) &&
          message.content.some((part) =>
            ["toolCall", "toolUse", "functionCall"].includes(part?.type),
          ));
      if (
        record.type !== "message" ||
        message?.role !== "assistant" ||
        !text ||
        toolTurn ||
        ["error", "aborted"].includes(message.stopReason)
      ) {
        return [];
      }
      return [
        {
          seq: row.seq,
          ownedByRun: message["__openclaw"]?.runId === runId,
          selectedByHistory: typeof selectedId === "string" && selectedId === record.id,
          text: textKind(text),
        },
      ];
    });
    return {
      prefixRestored: isDeepStrictEqual(rows.slice(0, fixture.rows.length), fixture.rows),
      appendedRows: tail.length,
      assistantFinalCount: candidates.length,
      lastAssistantFinal: candidates.at(-1) ?? null,
      lastRunOwnedFinal: candidates.findLast((row) => row.ownedByRun) ?? null,
    };
  }

  const receipt = completed.terminalReceipt;
  const matchingReceipt = receipt?.runId === runId && receipt?.sessionId === fixture.sessionId;
  const diagnostic = JSON.stringify({
    scenario: "cold-transcript-recall",
    runId,
    atWaitReturn: {
      matchesRun: completed.runId === runId,
      providerStarted: completed.providerStarted === true,
      receipt: !receipt ? "absent" : matchingReceipt ? "matching" : "mismatched",
      hasAssistantAppendKey: matchingReceipt && Boolean(receipt.assistantTranscriptIdempotencyKey),
      visibleReply:
        completed.terminalReply?.disposition === "visible"
          ? textKind(completed.terminalReply.text?.trim())
          : null,
    },
    beforeHistory: durableSnapshot(beforeHistory),
    history: {
      sameSession: history.sessionId === fixture.sessionId,
      selectedSeed: typeof selectedId === "string" && selectedId === seeded?.id,
      selectedRun: selected?.["__openclaw"]?.runId === runId,
      selectedText: selected ? textKind(selectedText) : null,
    },
    afterHistory: durableSnapshot(afterHistory),
  });
  // Compare exact bytes without serializing the nonce, reply, or transcript into CI errors.
  assert.ok(completed.runId === runId, "agent.wait must report the recall run: " + diagnostic);
  assert.ok(
    selectedText === fixture.nonce,
    "The model must recall the code from cold history: " + diagnostic,
  );
  assert.ok(prefixRestored, "The restored transcript prefix must be unchanged: " + diagnostic);
  assert.ok(appended, "The completed turn must append to the restored transcript: " + diagnostic);
}
