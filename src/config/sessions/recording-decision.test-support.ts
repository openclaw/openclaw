import { expect } from "vitest";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { recordingRunId } from "./recording-attempt.js";
import { assertFreshRecording, decideRecording } from "./recording-decision.worker.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { appendTranscriptMessageInTransaction } from "./session-accessor.sqlite-transcript-message-append.js";
import { readPendingInput, mutatePendingInput } from "./session-pending-input-operations.kernel.js";
import type { WithTranscriptDatabase } from "./session-transcript-fixture.test-support.js";

export const recordingFixture = {
  originalId: "a".repeat(32),
  attempt: 0,
  destination: "b".repeat(43),
  cursor: null,
  lifecycleRevision: "life",
};
export function verifyRecordingDecision(withDatabase: WithTranscriptDatabase) {
  return withDatabase("recording-proof", async ({ database, scope }) => {
    const tx = <T>(fn: () => T) => runSqliteImmediateTransactionSync(database.db, fn);
    const { sessionId, sessionKey } = scope;
    tx(() =>
      writeSessionEntry(database, sessionKey, {
        sessionId,
        updatedAt: 1,
        lifecycleRevision: "life",
      }),
    );
    const run = (attempt: number) =>
      recordingRunId(
        { ...scope, expectedLeafEntryId: null, recordingAttempt: { ...recordingFixture, attempt } },
        "owner",
      )!;
    const runId = run(0);
    const idempotencyKey = runId + ":user";
    const message = { role: "user", content: "clip", timestamp: 1, idempotencyKey };
    const input = {
      sessionId,
      sessionKey,
      idempotencyKey,
      kind: "stage" as const,
      trackCompletion: false,
    };
    const expected = readPendingInput(database, input);
    if (expected.kind !== "stage") {
      throw new Error("Missing stage");
    }
    const decide = (attempt: number, close: boolean) =>
      tx(() => decideRecording(database, scope, run(attempt) + ":user", close));
    expect(decide(1, false)).toBe("local-only");
    expect(decide(0, false)).toBe("fresh");
    expect(decide(0, true)).toBe("not-sent");
    expect(() =>
      mutatePendingInput(
        {
          ...input,
          runId,
          requestHash: "request:clip",
          lifecycleGeneration: "life",
          inputId: "input",
          expected,
          messageJson: JSON.stringify(message),
        },
        { writeTransaction: (_label, _owner, write) => tx(() => write(database)), admit() {} },
        () => {},
      ),
    ).toThrow(/admission is closed/);
    const append = (attempt: number) =>
      tx(() =>
        appendTranscriptMessageInTransaction(
          database,
          scope,
          {
            message: { ...message, idempotencyKey: run(attempt) + ":user" },
          },
          undefined,
          { assertFreshRecording },
        ),
      );
    expect(() => append(0)).toThrow(/admission is closed/);
    expect(decide(0, true)).toBe("not-sent");
    expect(decide(1, false)).toBe("fresh");
    const committed = append(1);
    expect(committed?.result.messageId).toBeTruthy();
    expect(decide(1, true)).toBe("accepted");
    expect(append(1)?.result.messageId).toBe(committed?.result.messageId);
    expect(decide(0, true)).toBe("local-only");
    const sibling = tx(() =>
      appendTranscriptMessageInTransaction(database, scope, {
        parentId: null,
        message: { role: "user", content: "other branch", timestamp: 2 },
      }),
    );
    expect(sibling?.result.effectiveParentId).toBeNull();
    expect(decide(1, true)).toBe("accepted");
  });
}
