import { expect, it } from "vitest";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptMessageSync } from "../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { confirmDictationReceipt } from "./dictation-receipt.js";

it("confirms only the original dictated turn among identical transcripts in the admitted nondefault store", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const database = openOpenClawAgentDatabase({
      agentId: "main",
      path: state.statePath("shared.sqlite"),
    });
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:dictation",
      sessionId: "dictation",
      storePath: database.path,
    };
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const message = { role: "user", content: "Exactly", __openclaw: { senderName: "Listener" } };
    for (const eventId of ["first", "second"]) {
      expect(
        appendTranscriptMessageSync(scope, {
          eventId,
          message: { ...message, idempotencyKey: `${eventId}:user` },
        }),
      ).toMatchObject({ ok: true });
    }
    for (const runId of ["missing", "first", "first"]) {
      await confirmDictationReceipt({ ...scope, runId });
    }
    const events = readTranscriptEventRows(database, scope.sessionId).map(
      ({ eventJson }): unknown => JSON.parse(eventJson),
    );
    expect(events).toMatchObject([
      { type: "session", id: scope.sessionId },
      {
        id: "first",
        message: { ...message, __openclaw: { senderName: "Listener", dictationAudioSent: true } },
      },
      { id: "second", message },
    ]);
    expect(events[2]).not.toHaveProperty("message.__openclaw.dictationAudioSent");
  });
});
