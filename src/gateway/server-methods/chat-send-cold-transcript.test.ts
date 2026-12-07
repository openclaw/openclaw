import { expect, it, vi } from "vitest";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { runSessionColdStorageMaintenance } from "../../config/sessions/session-cold-storage.js";
import { SessionTranscriptColdError } from "../../config/sessions/session-transcript-cold-error.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();

it.each(["current-leaf", "obsolete-leaf", "incomplete-navigation"])(
  "checks the displayed leaf %s when resuming an archived transcript",
  async (expectedLeafEntryId) => {
    await using fixture = await createBrowserFollowupFixture({
      active: false,
      persistDuringDispatch: true,
    });
    await appendTranscriptMessage(fixture.scope, {
      eventId: "current-leaf",
      message: { role: "assistant", content: "A reply to keep.", timestamp: 2 },
    });
    const before = fixture.readTranscript();
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteScope(fixture.scope)),
    ).db;
    const readArchive = () =>
      database
        .prepare("SELECT * FROM session_transcript_cold_archives WHERE session_id = ?")
        .get(fixture.scope.sessionId);
    const cfg = fixture.context.getRuntimeConfig();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
    try {
      const archived = await runSessionColdStorageMaintenance({
        config: {
          ...cfg,
          session: {
            ...cfg.session,
            store: fixture.scope.storePath,
            maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
          },
        },
      });
      expect(archived.archivedTranscripts).toBe(1);
    } finally {
      clock.mockRestore();
    }

    const archive = readArchive();
    expect(archive).toBeDefined();
    expect(() => fixture.readTranscript()).toThrow(SessionTranscriptColdError);
    if (expectedLeafEntryId === "incomplete-navigation") {
      // Older or partially rebuilt archives cannot establish the active path.
      database
        .prepare(
          "UPDATE session_transcript_index_state SET needs_rebuild = 1 WHERE session_id = ?",
        )
        .run(fixture.scope.sessionId);
    }
    fixture.params.expectedLeafEntryId =
      expectedLeafEntryId === "incomplete-navigation" ? "current-leaf" : expectedLeafEntryId;
    const response = await fixture.send();
    const reply = response.mock.calls[0];
    const refusal = reply?.[2]?.message;
    if (expectedLeafEntryId !== "current-leaf") {
      expect(reply?.[0]).toBe(false);
      if (expectedLeafEntryId === "obsolete-leaf") {
        expect(reply?.[2], refusal).toMatchObject({
          code: "INVALID_REQUEST",
          details: { reason: "active-leaf-changed" },
        });
      } else {
        expect(refusal).toContain("is in cold storage");
      }
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(readArchive()).toEqual(archive);
      expect(() => fixture.readTranscript()).toThrow(SessionTranscriptColdError);
      return;
    }
    expect(reply, refusal).toMatchObject({ 0: true, 1: { status: "started" } });
    await fixture.finishDispatch();
    const after = fixture.readTranscript();
    expect(after).toEqual(expect.arrayContaining(before));
    expect(after).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ role: "user", content: fixture.params.message }),
      }),
    );
    expect(readArchive()).toBeUndefined();
    expect((await fixture.send()).mock.calls[0]?.[0]).toBe(true);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    expect(fixture.readTranscript()).toEqual(after);
  },
);
