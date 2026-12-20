import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { assistantText } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as sessions from "./session-accessor.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

it.each([
  ["idle", false],
  ["daily", false],
  ["idle", true],
] as const)(
  "carries only the ended session through %s resets after a placed background result (compressed, no facts: %s)",
  (reason, legacyRows) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const sessionKey = `agent:main:placed-${reason}`;
      const sessionId = `placed-${reason}`;
      const storePath = path.join(state.sessionsDir(), "sessions.json");
      const scope = { agentId: "main", sessionKey, sessionId, storePath };
      const previous = { sessionId, lifecycleRevision: "before", updatedAt: 1 };
      await sessions.upsertSessionEntryCore(scope, previous);
      const manager = await SessionManager.openAsync(scope);
      const askId = await manager.appendMessageAsync(makeUserMessage("start the report", 1));
      await manager.appendMessageAsync({ ...assistantText("started"), timestamp: 2 });
      const pending = {
        ...assistantText(legacyRows ? "report line. ".repeat(400) : "report ready"),
        provider: "openclaw",
        model: "automation-result",
        excludeFromContext: true,
        openclawModelPlacement: "pending",
        timestamp: 3,
      };
      const resultId = await manager.appendMessageAsync(pending);
      const markerId = await manager.appendCustomEntryAsync(
        BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
        { afterEntryId: manager.getAppendParentId(), resultEntryIds: [resultId] },
      );
      await manager.appendMessageAsync({ role: "user", content: "thanks", timestamp: 4 });
      if (legacyRows) {
        using database = new DatabaseSync(
          resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
        );
        const rows = database
          .prepare(
            `SELECT event.seq, event.event_zstd IS NOT NULL AS compressed
             FROM transcript_event_identities identity
             JOIN transcript_events event USING (session_id, seq)
             WHERE identity.session_id = ? AND identity.event_id IN (?, ?) ORDER BY event.seq`,
          )
          .all(sessionId, resultId ?? null, markerId) as { seq: number; compressed: number }[];
        expect(rows.map((row) => row.compressed)).toEqual([1, 0]);
        const drop = database.prepare(
          "DELETE FROM session_transcript_active_event_facts WHERE session_id = ? AND seq = ?",
        );
        for (const row of rows) {
          drop.run(sessionId, row.seq);
        }
      }

      await sessions.resetSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        resetBoundary: { context: "preserve-tail", reason, cwd: state.workspaceDir },
        buildNextEntry: () => ({ ...previous, lifecycleRevision: "after", updatedAt: 2 }),
      });

      const boundary = (await sessions.loadTranscriptEvents(scope)).findLast(
        (event) => (event as { type?: unknown }).type === "reset",
      );
      expect(boundary).toMatchObject({ type: "reset", reason, firstKeptEntryId: askId });

      const next = await SessionManager.openAsync(scope);
      const question = "what is on the calendar?";
      const questionId = await next.appendMessageAsync({
        role: "user",
        content: question,
        timestamp: 5,
      });
      await next.appendMessageAsync({ ...assistantText("nothing scheduled"), timestamp: 6 });
      await sessions.resetSessionEntryLifecycle({
        agentId: "main",
        storePath,
        target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
        resetBoundary: { context: "preserve-tail", reason, cwd: state.workspaceDir },
        buildNextEntry: () => ({ ...previous, lifecycleRevision: "after-again", updatedAt: 3 }),
      });

      const events = await sessions.loadTranscriptEvents(scope);
      expect(
        events.findLast((event) => (event as { type?: unknown }).type === "reset"),
      ).toMatchObject({
        firstKeptEntryId: questionId,
      });
      const context = (await SessionManager.openModelContextAsync(scope)).buildSessionContext();
      expect(context.messages).toEqual([
        expect.objectContaining({ role: "user", content: question }),
        expect.objectContaining({
          role: "assistant",
          content: [{ type: "text", text: "nothing scheduled" }],
        }),
      ]);
      expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ id: askId })]));
    }),
);
