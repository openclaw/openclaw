import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { readBoardHtml } from "../../boards/board-store.test-support.js";
import { SqliteBoardStore } from "../../boards/sqlite-board-store.js";
import {
  readSessionProgressCard,
  writeSessionProgressCard,
} from "../../session-cards/progress-card-store.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { owe } from "../../sessions/owed.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as sessions from "./session-accessor.js";
import { stageSessionPendingInput } from "./session-accessor.pending-inputs.js";
import { appendTranscriptMessageSync } from "./session-accessor.sqlite-transcript-write.kernel.js";
import { listSessionPendingInputs } from "./session-pending-input-history.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

it.each([
  ["single", "clear", false],
  ["single", "clear", true],
  ["batched", "clear", false],
  ["batched", "clear", true],
  ["batched", "preserve-tail", false],
] as const)("%s %s reset owns card and results (rollback=%s)", (writer, context, rollback) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sessionKey = "agent:main:reset-progress";
    const sessionId = "same-reset-session";
    const storePath = path.join(state.sessionsDir(), "sessions.json");
    const scope = { agentId: "main", sessionKey, sessionId, storePath };
    const cleared = context === "clear" && !rollback;
    const previous = { sessionId, lifecycleRevision: "before", updatedAt: 1 };
    await sessions.upsertSessionEntryCore(scope, previous);
    appendTranscriptMessageSync(scope, {
      eventId: "retained-message",
      message: { role: "user", content: "history" },
    });
    const database = openOpenClawAgentDatabase({
      agentId: "main",
      path: resolveSqliteTargetFromSessionStorePath(storePath, { agentId: "main" }).path,
    });
    const readCard = readSessionProgressCard.bind(null, database.db, sessionKey);
    const writeCard = writeSessionProgressCard.bind(null, database.db, sessionKey);
    const boards = new SqliteBoardStore({
      resolveSession: () => ({ agentId: "main", path: database.path, sessionKey }),
    });
    await boards.putWidget({
      sessionKey,
      name: "widget",
      content: { kind: "html", html: "<p>kept</p>" },
    });
    const boardBefore = await boards.getSnapshot({ sessionKey });
    await owe({ id: "exec:waiting", to: chatRef(scope), kind: "exec", text: "Exec completed" });
    const otherChat = { ...scope, sessionKey: "agent:main:other", sessionId: "other-session" };
    await sessions.upsertSessionEntryCore(otherChat, { sessionId: "other-session", updatedAt: 1 });
    await owe({ id: "exec:other", to: chatRef(otherChat), kind: "exec", text: "Exec completed" });
    await stageSessionPendingInput(scope, {
      runId: "older-result",
      message: {
        role: "user",
        content: "Exec completed before the update",
        timestamp: 1,
        idempotencyKey: "exec:older-result",
        provenance: { kind: "internal_system", sourceTool: "exec" },
      },
      assertCurrent() {},
      trackCompletion: false,
    });
    await stageSessionPendingInput(scope, {
      runId: "message",
      message: {
        role: "user",
        content: "next question",
        timestamp: 1,
        idempotencyKey: "message",
      },
      assertCurrent() {},
      trackCompletion: false,
    });
    const historyBefore = await sessions.loadTranscriptEvents(scope);
    const entryBefore = sessions.loadSessionEntry(scope);
    writeCard({ markdown: "old", steps: [{ step: "old", status: "in_progress" }] });
    const before = readCard();
    const invalidations: Array<[string | undefined, string, boolean]> = [];
    const unsubscribe = onSessionLifecycleEvent((event) => {
      if (event.reason === "progress-card-reset") {
        invalidations.push([event.agentId, event.sessionKey, database.db.isTransaction]);
      }
    });
    const entry = {
      ...previous,
      ...(rollback ? { parentSessionKey: "invalid" } : {}),
      lifecycleRevision: "after",
      updatedAt: 2,
    };
    const resetBoundary = { context, reason: "reset" as const, cwd: state.workspaceDir };
    const reset = () =>
      writer === "single"
        ? sessions.resetSessionEntryLifecycle({
            agentId: "main",
            storePath,
            target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
            resetBoundary,
            buildNextEntry: () => entry,
          })
        : sessions.applySessionEntryLifecycleMutation({
            agentId: "main",
            storePath,
            skipMaintenance: true,
            upserts: [{ sessionKey, entry, resetBoundary }],
          });
    try {
      if (rollback) {
        await expect(reset()).rejects.toThrow("refusing non-canonical session key write invalid");
        expect(sessions.loadSessionEntry(scope)).toEqual(entryBefore);
        expect(await sessions.loadTranscriptEvents(scope)).toEqual(historyBefore);
      } else {
        const sql = observeHostDataSql();
        using _ = { [Symbol.dispose]: sql.restore };
        await reset();
        expect(sql.queries, `${writer} reset caller-thread SQL`).toEqual([]);
      }
    } finally {
      unsubscribe();
    }
    {
      using reader = new DatabaseSync(database.path, { readOnly: true });
      expect(readSessionProgressCard(reader, sessionKey)).toEqual(cleared ? null : before);
    }
    const inputs = (await listSessionPendingInputs(scope)).items;
    expect(
      Object.fromEntries(
        inputs.map(({ message, state: kept, endCause }) => [message.content, [kept, endCause]]),
      ),
    ).toEqual({
      "Exec completed": cleared ? ["cancelled", "reset"] : ["queued", undefined],
      "Exec completed before the update": cleared ? ["cancelled", "reset"] : ["queued", undefined],
      "next question": ["queued", undefined],
    });
    expect((await listSessionPendingInputs(otherChat)).items).toEqual([
      expect.objectContaining({ state: "queued" }),
    ]);
    expect(await boards.getSnapshot({ sessionKey })).toEqual(boardBefore);
    expect((await readBoardHtml(boards, { sessionKey }, "widget"))?.html).toBe("<p>kept</p>");
    expect(readCard()).toEqual(cleared ? null : before);
    expect(invalidations).toEqual(cleared ? [["main", sessionKey, false]] : []);
    if (cleared) {
      writeCard({ steps: [{ step: "Fresh task", status: "completed" }] });
      expect(readCard()?.revision).toBe(3);
      writeCard({ expectedRevision: before!.revision });
      expect(readCard()?.revision).toBe(3);
    }
    expect(await sessions.loadTranscriptEvents(scope)).toContainEqual(
      expect.objectContaining({ id: "retained-message" }),
    );
  }),
);
