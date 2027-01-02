import assert from "node:assert/strict";
import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { collectCodeModeStoreWrites } from "../../agents/code-mode-session-store-replay.js";
import {
  bindCodeModeSessionStore,
  createCodeModeSessionStoreAccess,
  disposeCodeModeSessionStore,
} from "../../agents/code-mode-session-store.js";
import { withSessionState } from "../../agents/sessions/session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "../../agents/sessions/session-manager-reader.test-support.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import type { ToolSearchCatalogRef } from "../../agents/tool-search-types.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { withSqliteReaderOwner } from "../../infra/sqlite-reader-lifecycle.js";
import * as sqliteTransactions from "../../infra/sqlite-transaction.js";
import { createNestedToolActivity } from "../../sessions/nested-tool-activity.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { appendTranscriptEvent } from "./session-accessor.js";
import { seedUnindexedTranscriptForTest } from "./session-accessor.sqlite-import.test-support.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import * as hydration from "./session-transcript-hydration.js";
import type {
  SessionTranscriptMaintenanceCheckpoint,
  SessionTranscriptMaintenanceFacts,
} from "./session-transcript-hydration.types.js";
import { readSessionTranscriptMaintenance } from "./session-transcript-maintenance-read.js";
import { runWithSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { waitForSessionTranscriptProjection } from "./session-transcript-reconcile.js";
import * as reportReader from "./session-transcript-report-read.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { createTranscriptPayloadUpdater, prepareTranscriptPayload } from "./transcript-payload.js";

const customType = "openclaw.code-mode-store";
const storeWrite = (value: unknown) => ({
  set: { key: value },
  delete: [],
  networkContent: { key: true },
});

function nestedActivity(id: string, scopeId = "attempt") {
  return messageEvent(
    id,
    null,
    createNestedToolActivity({
      runId: "run",
      scopeId,
      afterEntryId: null,
      startOrder: 0,
      toolCallId: id,
      toolName: "lookup",
      input: {},
      result: { content: [{ type: "text", text: "accepted evidence ".repeat(256) }] },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    }),
  );
}

it("reads only the selected ancestry for a late indexed sibling", () =>
  withSessionState("rewrite-late-sibling", async ({ scope }) => {
    const message = (id: string, parent: string | null) =>
      messageEvent(id, parent, makeUserMessage(id, 1));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      message("root", null),
      message("first", "root"),
      ...Array.from({ length: 512 }, (_, i) => message(`old-${i}`, i ? `old-${i - 1}` : "first")),
      { ...message("late", "first"), appendMode: "side" },
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const { version } = readSessionTranscriptMaintenance(database, scope, { operation: "version" });
    assert(version);
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      const page = readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        entryId: "first",
        pendingLeafId: "late",
        retainedIds: ["first", "late"],
        version,
      });
      expect(page.rewrite).toEqual({ parentId: "root", order: ["first", "late"], keptTargets: [] });
      expect(page.events).toEqual([]);
      expect(reads.rowCounts.transcript).toBeGreaterThan(0);
      expect(reads.rowCounts.transcript).toBeLessThan(24);
      expect(reads.textBytes.transcript).toBeLessThan(16 * 1024);
    } finally {
      reads.restore();
    }
  }));

it.each(["forward", "cycle", "side"] as const)(
  "replays ancestry above an inactive rewrite predecessor with a %s reference",
  (mode) =>
    withSessionState(`rewrite-predecessor-${mode}`, async ({ scope }) => {
      const message = (id: string, parent: string | null) =>
        messageEvent(id, parent, makeUserMessage(id, 1));
      const forward = mode === "forward";
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        ...(mode === "side"
          ? [message("older", "parent"), { ...message("root", null), appendMode: "side" as const }]
          : [message("root", forward ? null : "root")]),
        message("parent", forward ? "chosen" : "root"),
        message("chosen", "parent"),
        message("alternative", forward ? "root" : null),
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      const { version } = readSessionTranscriptMaintenance(database, scope, {
        operation: "version",
      });
      assert(version);
      const read = () =>
        readSessionTranscriptMaintenance(database, scope, {
          operation: "rewrite",
          version,
          entryId: "chosen",
          pendingLeafId: "chosen",
          retainedIds: ["chosen"],
        });
      if (forward) {
        expect(read().rewrite).toEqual({ parentId: "parent", order: ["chosen"], keptTargets: [] });
      } else {
        expect(read).toThrow("Transcript rewrite entry is not on the selected path");
      }
    }),
);

it.each([
  ["missing", "reset", 2],
  ["untyped", "reset", 2],
  ["blank", "reset", 2],
  ["missing", "alternative", 4],
  ["missing", "kept", 5],
  ["untyped", "kept", 5],
  ["blank", "kept", 5],
] as const)("preserves the selected branch with a %s identity for %s", (mode, damagedId, seq) =>
  withSessionState(`rewrite-reset-${mode}-${damagedId}`, async ({ scope }) => {
    const message = (id: string, parent: string | null) =>
      messageEvent(id, parent, makeUserMessage(id, 1));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      message("root", null),
      { type: "reset", id: "reset", parentId: "root", reason: "new" },
      message("chosen", "root"),
      message("alternative", "reset"),
      { type: "leaf", id: "kept", parentId: "alternative", targetId: "root" },
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const db = getSessionKysely(database.db);
    const changed =
      mode === "missing"
        ? executeSqliteQuerySync(
            database.db,
            db
              .deleteFrom("transcript_event_identities")
              .where("session_id", "=", scope.sessionId)
              .where("event_id", "=", damagedId)
              .returning("seq"),
          )
        : executeSqliteQuerySync(
            database.db,
            db
              .updateTable("transcript_event_identities")
              .set({ event_type: mode === "blank" ? "" : null })
              .where("session_id", "=", scope.sessionId)
              .where("event_id", "=", damagedId)
              .returning("seq"),
          );
    expect(changed.rows).toEqual([{ seq }]);
    const { version } = readSessionTranscriptMaintenance(database, scope, {
      operation: "version",
    });
    assert(version);
    const page = readSessionTranscriptMaintenance(database, scope, {
      operation: "rewrite",
      version,
      entryId: "chosen",
      pendingLeafId: "chosen",
      retainedIds: ["chosen"],
    });
    expect(page.rewrite).toEqual({ parentId: "reset", order: ["chosen"], keptTargets: [] });
    const active = readSessionTranscriptMaintenance(database, scope, {
      operation: "rewrite",
      version,
      entryId: "alternative",
      retainedIds: ["alternative"],
      firstKeptIds: ["kept"],
    });
    expect(active.rewrite?.keptTargets).toEqual([["kept", "alternative"]]);
  }),
);

it("pages selected rewrite gaps without loading retained bodies or abandoned branches", () =>
  withSessionState("rewrite-selected", async ({ scope }) => {
    const message = (id: string, parentId: string | null, text = id) =>
      messageEvent(id, parentId, makeUserMessage(text, 1));
    const gap = Array.from({ length: 130 }, (_, index) =>
      message(`gap-${index}`, index ? `gap-${index - 1}` : "start"),
    );
    const large = "unchanged ".repeat(60 * 1024);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      message("prefix", null, large),
      message("start", "prefix", large),
      { ...message("abandoned", "start", large), appendMode: "side" },
      {
        type: "leaf",
        id: "kept",
        parentId: "abandoned",
        targetId: "start",
        appendParentId: "start",
      },
      ...gap,
      message("end", "gap-129", large),
      ...Array.from({ length: 300 }, (_, index) =>
        message(`later-${index}`, index ? `later-${index - 1}` : "end", "later ".repeat(100)),
      ),
      { type: "leaf", id: "back", parentId: "later-299", targetId: "end", appendParentId: "end" },
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const { version } = readSessionTranscriptMaintenance(database, scope, { operation: "version" });
    assert(version);
    const read = (entryId: string) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        version,
        entryId,
        retainedIds: ["start", "end"],
        firstKeptIds: ["kept", "prefix"],
      });
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      const first = read("start");
      expect(first.rewrite?.parentId).toBe("prefix");
      expect(first.rewrite?.keptTargets).toEqual([["kept", "start"]]);
      expect(first.rewrite?.nextEntryId).toBe("gap-127");
      const last = read("gap-127");
      expect(last.rewrite).toMatchObject({
        parentId: "gap-126",
        order: ["gap-127", "gap-128", "gap-129", "end"],
      });
      expect(last.rewrite?.nextEntryId).toBeUndefined();
      expect(last.version).toEqual(first.version);
      expect([...(first.events ?? []), ...(last.events ?? [])]).toEqual(gap);
      const beforeSibling = reads.rowCounts.transcript;
      const sibling = readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        version,
        entryId: "start",
        pendingLeafId: "abandoned",
        retainedIds: ["start", "abandoned"],
      });
      expect(sibling.rewrite).toEqual({
        keptTargets: [],
        parentId: "prefix",
        order: ["start", "abandoned"],
      });
      expect(sibling.events).toEqual([]);
      const siblingRows = reads.rowCounts.transcript - beforeSibling;
      expect(siblingRows).toBeGreaterThan(0);
      expect(siblingRows).toBeLessThan(gap.length);
      expect(reads.textBytes.transcript).toBeLessThan(128 * 1024);
      expect(() => read("abandoned")).toThrow("selected");
      const local = {
        operation: "rewrite",
        version,
        pendingLeafId: "later-299",
        retainedIds: [],
      } as const;
      const head = readSessionTranscriptMaintenance(database, scope, {
        ...local,
        entryId: "prefix",
      });
      expect(head.rewrite?.order).toEqual(["prefix"]);
      const seqs = head.rewrite?.branchSeqs;
      assert(seqs);
      expect(seqs).toHaveLength(gap.length + 303);
      const beforeContinuation = reads.rowCounts.transcript;
      const continuation = readSessionTranscriptMaintenance(database, scope, {
        ...local,
        entryId: "start",
        branchWindow: seqs.slice(0, 130),
      });
      expect(continuation.rewrite?.parentId).toBe("prefix");
      expect(continuation.rewrite?.nextEntryId).toBe("gap-127");
      expect(continuation.rewrite?.branchSeqs).toBeUndefined();
      expect(continuation.events?.slice(1)).toEqual(gap.slice(0, 127));
      expect(reads.rowCounts.transcript - beforeContinuation).toBeLessThan(300);
    } finally {
      reads.restore();
    }
    const bytesPage = readSessionTranscriptMaintenance(database, scope, {
      operation: "rewrite",
      entryId: "prefix",
      retainedIds: [],
      version,
    });
    expect(bytesPage.rewrite).toEqual({
      keptTargets: [],
      order: ["prefix"],
      parentId: null,
      nextEntryId: "start",
    });
    expect(bytesPage.events).toHaveLength(1);
    const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: "end" });
    assert(anchor);
    expect(() =>
      runWithSessionTranscriptReadFence({ ...anchor, role: "user", logicalTurnId: "current" }, () =>
        read("gap-127"),
      ),
    ).toThrow("current-turn admission fence");
    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync(makeUserMessage("concurrent", 2));
    expect(() => read("gap-127")).toThrow("Session transcript changed");
  }));

it("resolves an indexed stale selection after an imported reset", () =>
  withSessionState("rewrite-imported-reset", async ({ scope }) => {
    const { sessionId } = scope;
    const prefix = Array.from({ length: 96 }, (_, index) =>
      messageEvent(
        `past-${index}`,
        index ? `past-${index - 1}` : null,
        makeUserMessage("past", index),
      ),
    );
    await seedUnindexedTranscriptForTest({
      ...scope,
      entry: { sessionId, updatedAt: 2 },
      events: [
        { type: "session", id: sessionId, version: 3 },
        ...prefix,
        messageEvent("stale", prefix.at(-1)!.id, makeUserMessage("old", 1)),
        { type: "reset", id: "reset", parentId: "stale", reason: "new" },
        messageEvent("selected", "reset", makeUserMessage("new", 2)),
      ].map((event, seq) => ({
        seq,
        session_id: sessionId,
        created_at: seq,
        event_json: JSON.stringify(event),
      })),
    });
    expect(
      await appendTranscriptEvent(scope, {
        type: "leaf",
        id: "kept",
        parentId: "selected",
        targetId: "stale",
      }),
    ).toBe(true);
    await waitForSessionTranscriptProjection(scope);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const { version } = readSessionTranscriptMaintenance(database, scope, { operation: "version" });
    assert(version);
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      const page = readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        entryId: "selected",
        version,
        retainedIds: ["selected"],
        firstKeptIds: ["selected", "stale"],
      });
      expect(page.rewrite?.keptTargets).toEqual([]);
      expect(reads.rowCounts.transcript).toBeGreaterThan(0);
      expect(reads.rowCounts.transcript).toBeLessThan(prefix.length);
    } finally {
      reads.restore();
    }
    expect(
      readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        entryId: "selected",
        version,
        retainedIds: ["selected"],
        firstKeptIds: ["kept"],
      }).rewrite?.keptTargets,
    ).toEqual([["kept", "selected"]]);
  }));

it("finds a bookmark clear across a gap in the transcript identity index", () =>
  withSessionState("rewrite-label-gap", async ({ scope }) => {
    const bookmark = {
      type: "label",
      id: "bookmark",
      parentId: "item",
      targetId: "item",
      label: "old",
    };
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      messageEvent("item", null, makeUserMessage("item", 1)),
      bookmark,
      { type: "label", id: "cleared", parentId: "bookmark", targetId: "item" },
      messageEvent("other", "cleared", makeUserMessage("other", 2)),
      ...Array.from({ length: 130 }, (_, index) => ({
        type: "label",
        id: `note-${index}`,
        parentId: index ? `note-${index - 1}` : "other",
        targetId: "other",
        label: "x".repeat(2048),
      })),
      {
        type: "leaf",
        id: "cursor",
        parentId: "note-129",
        targetId: "bookmark",
        appendParentId: "bookmark",
      },
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const removed = executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .deleteFrom("transcript_event_identities")
        .where("session_id", "=", scope.sessionId)
        .where("event_id", "=", "cleared")
        .returning("seq"),
    );
    expect(removed.rows).toEqual([{ seq: 3 }]);
    const { version } = readSessionTranscriptMaintenance(database, scope, { operation: "version" });
    assert(version);
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      const current = readSessionTranscriptMaintenance(database, scope, {
        operation: "rewrite",
        version,
        labelTargets: ["item"],
        fromSeq: 2,
      });
      expect(current.labels).toMatchObject([{ targetId: "item", label: undefined }]);
      expect(reads.rowCounts.transcript).toBeGreaterThan(0);
      expect(reads.counts.transcript).toBeLessThan(24);
      expect(reads.textBytes.transcript).toBeLessThan(64 * 1024);
    } finally {
      reads.restore();
    }
  }));

it.each([true, false])("ignores a targetless kept marker during rewrite (indexed: %s)", (indexed) =>
  withSessionState("rewrite-kept-malformed", async ({ scope }) => {
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      messageEvent("current", null, makeUserMessage("current", 1)),
      { type: "leaf", id: "kept", parentId: "current" },
      {
        type: "compaction",
        id: "summary",
        parentId: "current",
        summary: "summary",
        tokensBefore: 3,
        firstKeptEntryId: "kept",
      },
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const db = getSessionKysely(database.db);
    const marker = db
      .selectFrom("transcript_event_identities")
      .select("event_type")
      .where("session_id", "=", scope.sessionId)
      .where("event_id", "=", "kept");
    expect(executeSqliteQuerySync(database.db, marker).rows).toEqual([{ event_type: "leaf" }]);
    if (!indexed) {
      executeSqliteQuerySync(
        database.db,
        db
          .deleteFrom("transcript_event_identities")
          .where("session_id", "=", scope.sessionId)
          .where("event_id", "=", "kept"),
      );
    }
    const { version } = readSessionTranscriptMaintenance(database, scope, { operation: "version" });
    assert(version);
    const page = readSessionTranscriptMaintenance(database, scope, {
      operation: "rewrite",
      entryId: "current",
      version,
      retainedIds: ["current"],
    });
    expect(page.rewrite).toMatchObject({ order: ["current", "summary"], keptTargets: [] });
  }),
);

it.each(["missing", "later", "unindexed"] as const)(
  "rejects a kept selection with an invalid append parent before the first reset (%s)",
  (mode) =>
    withSessionState(`rewrite-kept-${mode}`, async ({ scope }) => {
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        messageEvent("old", null, makeUserMessage("old", 1)),
        messageEvent("current", "old", makeUserMessage("current", 2)),
        {
          type: "leaf",
          id: "kept",
          parentId: "current",
          targetId: "old",
          appendParentId: mode === "later" ? "later" : "missing",
        },
        messageEvent("later", "current", makeUserMessage("later", 3)),
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      if (mode === "unindexed") {
        const changed = executeSqliteQuerySync(
          database.db,
          getSessionKysely(database.db)
            .deleteFrom("transcript_event_identities")
            .where("session_id", "=", scope.sessionId)
            .where("event_id", "=", "kept")
            .returning("seq"),
        );
        expect(changed.rows).toEqual([{ seq: 3 }]);
      }
      const { version } = readSessionTranscriptMaintenance(database, scope, {
        operation: "version",
      });
      assert(version);
      expect(() =>
        readSessionTranscriptMaintenance(database, scope, {
          operation: "rewrite",
          entryId: "current",
          version,
          retainedIds: ["current", "later"],
          firstKeptIds: ["kept"],
        }),
      ).toThrow("Invalid transcript retention selection");
    }),
);

it.each(["stale", "after-reset", "prior-control", "invalid prior selection"] as const)(
  "resolves a %s selection after a reset when reading a kept range",
  (selection) =>
    withSessionState("rewrite-stale-selection", async ({ scope }) => {
      const prefix = Array.from({ length: 80 }, (_, i) =>
        messageEvent("old-" + i, i ? "old-" + (i - 1) : null, makeUserMessage("prior", i)),
      );
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        ...prefix,
        ...Array.from({ length: 20 }, (_, i) => ({
          type: "leaf" as const,
          id: "rewind-" + i,
          parentId: i ? "old-0" : "old-79",
          targetId: "old-0",
          appendParentId:
            i === 0 && selection === "invalid prior selection" ? scope.sessionId : "old-0",
        })),
        messageEvent("stale", "old-0", makeUserMessage("old", 1)),
        { type: "reset", id: "reset", parentId: "stale", reason: "new" },
        messageEvent("selected", "reset", makeUserMessage("new", 2)),
        ...(selection === "stale"
          ? []
          : [messageEvent("later", "selected", makeUserMessage("abandoned", 3))]),
        ...(selection === "prior-control"
          ? [{ type: "leaf" as const, id: "earlier", parentId: "later", targetId: "selected" }]
          : []),
        {
          type: "leaf",
          id: "kept",
          parentId: selection === "after-reset" ? "later" : "selected",
          targetId: selection === "after-reset" ? "selected" : "stale",
        },
        messageEvent("next", "selected", makeUserMessage("next", 3)),
        ...(selection === "prior-control"
          ? [
              {
                type: "leaf" as const,
                id: "invalid-later",
                parentId: "next",
                targetId: "next",
                appendParentId: scope.sessionId,
              },
            ]
          : []),
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      const { version } = readSessionTranscriptMaintenance(database, scope, {
        operation: "version",
      });
      assert(version);
      const reads = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["transcript"],
        (sql) =>
          /\b(?:transcript_events|transcript_event_identities)\b/i.test(sql) ? "transcript" : null,
      );
      try {
        const read = () =>
          readSessionTranscriptMaintenance(database, scope, {
            operation: "rewrite",
            entryId: "selected",
            version,
            retainedIds: ["selected", "next"],
            firstKeptIds: ["kept"],
          }).rewrite?.keptTargets;
        if (selection === "invalid prior selection") {
          expect(read).toThrow("Invalid transcript retention selection");
          return;
        }
        expect(read()).toEqual([["kept", "selected"]]);
        if (selection !== "prior-control") {
          expect(reads.counts.transcript).toBeGreaterThan(0);
          expect(reads.counts.transcript).toBeLessThan(20);
          expect(reads.rowCounts.transcript).toBeLessThan(prefix.length);
        }
      } finally {
        reads.restore();
      }
    }),
);

it("reads only nested activity candidates while preserving selected corruption failures", () =>
  withSessionState("nested-maintenance-selection", async ({ scope }) => {
    const first = nestedActivity("first");
    const last = nestedActivity("last");
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      messageEvent("unrelated", "first", {
        role: "toolResult",
        content: [{ type: "text", text: "unrelated body ".repeat(16 * 1024) }],
      }),
      nestedActivity("other-scope", "other"),
      last,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const db = getSessionKysely(database.db);
    const read = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "nested-activity",
        scopeId: "attempt",
        firstEntryId: "first",
        lastEntryId: "last",
      }).events;
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      expect(read()).toEqual([first, last]);
      expect(reads.textBytes.transcript).toBeLessThan(32 * 1024);
      const corrupt = (seq: number) =>
        executeSqliteQuerySync(
          database.db,
          db
            .updateTable("transcript_events")
            .set({ event_zstd: Buffer.from([1, 2, 3]) })
            .where("session_id", "=", scope.sessionId)
            .where("seq", "=", seq)
            .where("event_json", "is", null)
            .returning("seq"),
        ).rows;
      expect(corrupt(2)).toEqual([{ seq: 2 }]);
      expect(read()).toEqual([first, last]);
      expect(corrupt(4)).toEqual([{ seq: 4 }]);
      expect(read).toThrow();
    } finally {
      reads.restore();
    }
  }));

it.each(["message", "type", "customType", "inline", "role"] as const)(
  "preserves nested evidence across %s envelopes",
  (kind) =>
    withSessionState(`nested-maintenance-${kind}`, async ({ scope }) => {
      const first = nestedActivity("first");
      const middle = nestedActivity("middle");
      const last = nestedActivity("last");
      await replaceTranscriptEvents(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        first,
        middle,
        last,
      ]);
      const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
      let raw = JSON.stringify(middle);
      if (kind === "message") {
        raw = raw.replace(
          '"message":',
          '"message":{"role":"user","customType":"other"},"message":',
        );
      } else if (kind === "type") {
        raw = raw.replace('"type":"message"', '"type":"custom","type":"message"');
      } else if (kind === "customType") {
        raw = raw.replace('"customType":', '"customType":"other","customType":');
      } else if (kind === "role") {
        raw = raw.replace('"role":"custom"', '"role":"user"');
      }
      const payload = prepareTranscriptPayload(database.db, raw);
      if (kind === "inline") {
        payload.event_json = raw;
        payload.event_zstd = null;
        payload.navigation_json = null;
      } else {
        expect(payload.event_json).toBeNull();
      }
      createTranscriptPayloadUpdater(database.db, scope.sessionId)({ ...payload, seq: 2 });
      const result = readSessionTranscriptMaintenance(database, scope, {
        operation: "nested-activity",
        scopeId: "attempt",
        firstEntryId: "first",
        lastEntryId: "last",
      });
      expect(result.events).toEqual([first, JSON.parse(raw), last]);
    }),
);

it("replays matching custom bodies and skips unrelated entries on the selected branch", () =>
  withSessionState("maintenance-custom-selection", async ({ scope }) => {
    const other = "unrelated";
    const body = "durable body ".repeat(1024);
    const entry = (id: string, parentId: string | null, type: string, value: string) => ({
      type: "custom",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: type,
      data: storeWrite(value),
    });
    const first = entry("first", null, customType, "first");
    const compressed = entry("compressed", "first", customType, body);
    const leaf = entry("last", "compressed", other, body);
    const escapedType = "plugin-\ud800";
    const escaped = entry("escaped", "first", escapedType, body);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      compressed,
      leaf,
      escaped,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const raw = JSON.stringify(compressed).replace(
      '"customType":',
      '"customType":"unrelated","customType":',
    );
    const payload = prepareTranscriptPayload(database.db, raw);
    expect(payload.event_zstd).not.toBeNull();
    update({ ...payload, seq: 2 });
    const unrelated = prepareTranscriptPayload(
      database.db,
      JSON.stringify(leaf).replace('"customType":', `"customType":"${customType}","customType":`),
    );
    expect(unrelated.event_zstd).not.toBeNull();
    update({ ...unrelated, event_zstd: Buffer.from([1, 2, 3]), seq: 3 });
    const read = (type: string, leafEntryId = leaf.id) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        customType: type,
        leafEntryId,
      }).events;
    expect(read(customType)).toEqual([first, compressed]);
    expect(read(escapedType, escaped.id)).toEqual([escaped]);
    expect(() => read(other)).toThrow();
    const replay = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: leaf.id,
      }).store;
    expect(replay()?.writes.get(null)?.get("key")).toEqual({ value: body, networkContent: true });

    const legacyPayload = prepareTranscriptPayload(database.db, JSON.stringify(compressed));
    assert(legacyPayload.navigation_json);
    const legacy: unknown = JSON.parse(legacyPayload.navigation_json);
    assert(isRecord(legacy) && isRecord(legacy.navigation));
    delete legacy.navigation.customType;
    update({ ...legacyPayload, navigation_json: JSON.stringify(legacy), seq: 2 });
    expect(read(customType)).toEqual([first, compressed]);
    update({ ...payload, event_zstd: Buffer.from([1, 2, 3]), seq: 2 });
    expect(replay).toThrow();
  }));

it("streams consecutive Code Mode bodies and folds each before decoding the next", () =>
  withSessionState("maintenance-code-mode-body-runs", async ({ scope }) => {
    const body = "durable Code Mode value ".repeat(512);
    const entry = (id: string, parentId: string | null, type: string = customType) => ({
      type: "custom",
      id,
      parentId,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: type,
      data: storeWrite(body + id),
    });
    const first = entry("first", null);
    const second = entry("second", first.id);
    const unrelated = entry("unrelated", second.id, "other");
    const isolated = entry("isolated", unrelated.id);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      second,
      unrelated,
      isolated,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const prepare = (event: unknown) => {
      const payload = prepareTranscriptPayload(database.db, JSON.stringify(event));
      expect(payload.event_json).toBeNull();
      return payload;
    };
    const corrupt = Buffer.from([1, 2, 3]);
    update({ ...prepare(unrelated), event_zstd: corrupt, seq: 3 });
    const replay = () =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: isolated.id,
      }).store;
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["bodies"],
      (sql) => (sql.includes("openclaw_transcript_payload_decode") ? "bodies" : null),
    );
    try {
      expect(replay()).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: body + isolated.id, networkContent: true }]])],
        ]),
        incremental: false,
      });
      expect(reads.counts.bodies).toBe(2);
      expect(reads.rowCounts.bodies).toBe(3);

      update({ ...prepare(second), event_zstd: corrupt, seq: 2 });
      update({
        ...prepare({ ...first, data: { ...first.data, networkContent: { key: "invalid" } } }),
        seq: 1,
      });
      reads.counts.bodies = 0;
      reads.rowCounts.bodies = 0;
      expect(replay).toThrow("invalid content provenance");
      expect(reads.counts.bodies).toBe(1);
      expect(reads.rowCounts.bodies).toBe(1);

      // Node 24 can replay a failed SQLite decoder's error on the next statement reset.
      // Exercise that failure last, with the same corrupt second row and a valid first row.
      update({ ...prepare(first), seq: 1 });
      expect(replay).toThrow("Corrupt transcript body");
    } finally {
      reads.restore();
    }
  }));

function checkpoint(result: SessionTranscriptMaintenanceFacts, leafEntryId: string | null) {
  assert(result.version?.generation && result.version.rawSeq !== null);
  return {
    generation: result.version.generation,
    rawSeq: result.version.rawSeq,
    leafEntryId,
  } satisfies SessionTranscriptMaintenanceCheckpoint;
}

it("explains Code Mode replay on slow reads without logging saved values or checkpoint details", () =>
  withSessionState("maintenance-replay-diagnostics", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    const leafEntryId = await manager.appendCustomEntryAsync(
      customType,
      storeWrite("private value"),
    );
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const snapshot = sqliteTransactions.runSqliteReadSnapshotSync;
    const logger = { warn: vi.fn() };
    using _ = vi
      .spyOn(sqliteTransactions, "runSqliteReadSnapshotSync")
      .mockImplementation((db, read, options) =>
        snapshot(db, read, { ...options, logger, slowTransactionHoldMs: 0 }),
      );
    const read = (reason: string, previous?: SessionTranscriptMaintenanceCheckpoint) => {
      logger.warn.mockClear();
      const result = withSqliteReaderOwner(
        { operation: "sessions.transcript-maintenance", ownerKind: "worker" },
        () =>
          readSessionTranscriptMaintenance(database, scope, {
            operation: "code-mode-store",
            leafEntryId,
            checkpoint: previous,
          }),
        { maintenanceOperation: "code-mode-store" },
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "slow SQLite transaction hold",
        expect.objectContaining({
          context: { maintenanceOperation: "code-mode-store", codeModeReplay: reason },
        }),
      );
      expect(result.store?.incremental).toBe(reason === "incremental");
      return result;
    };

    const saved = checkpoint(read("no-checkpoint"), leafEntryId);
    read("incremental", saved);
    read("generation-changed", { ...saved, generation: "another-generation" });
    read("checkpoint-out-of-range", { ...saved, rawSeq: saved.rawSeq + 1 });
    read("suffix-rejected", { ...saved, leafEntryId: "another-leaf" });
  }));

it("returns compact Code Mode replay across new turns instead of retransferring historical values", () =>
  withSessionState("maintenance-reply", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    for (let index = 0; index < 16; index++) {
      await manager.appendCustomEntryAsync(
        customType,
        storeWrite(`${index}:` + "x".repeat(32 * 1024)),
      );
    }
    await manager.appendCustomEntryAsync(customType, storeWrite("kept"));
    const replyBytes: number[] = [];
    const prepare = hydration.prepareSessionTranscriptHydration;
    const observe = vi
      .spyOn(hydration, "prepareSessionTranscriptHydration")
      .mockImplementation((...args) => {
        const reader = prepare(...args);
        return {
          ...reader,
          async readMaintenance(request) {
            const result = await reader.readMaintenance(request);
            replyBytes.push(serialize(result).byteLength);
            return result;
          },
        };
      });
    const load = () =>
      withSelectedTranscriptReader(
        scope,
        async () => {
          const owner: ToolSearchCatalogRef = {
            current: {
              entries: [],
              counterScope: "maintenance",
              searchCount: 0,
              describeCount: 0,
              callCount: 0,
            },
          };
          bindCodeModeSessionStore(owner, manager);
          const cell = createCodeModeSessionStoreAccess(
            { catalogRef: owner, sessionId: scope.sessionId, runId: "maintenance" },
            new AbortController().signal,
          );
          try {
            return await cell.load("key");
          } finally {
            cell.close();
            owner.current = undefined;
            disposeCodeModeSessionStore(owner);
          }
        },
        true,
      );
    try {
      await expect(load()).resolves.toEqual({ value: "kept", networkContent: true });
      await manager.appendMessageAsync(makeUserMessage("Cron-style next turn", 1));
      await expect(load()).resolves.toEqual({ value: "kept", networkContent: true });
      await manager.appendCustomEntryAsync(customType, storeWrite("changed"));
      await expect(load()).resolves.toEqual({ value: "changed", networkContent: true });
      expect(replyBytes).toHaveLength(3);
      expect(Math.max(...replyBytes)).toBeLessThan(2048);
    } finally {
      observe.mockRestore();
    }
  }));

it("keeps Code Mode replay incremental after a turn saves large values", () =>
  withSessionState("maintenance-checkpoint-large-write", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    let leaf = await manager.appendCustomEntryAsync(customType, storeWrite("previous"));
    let saved = checkpoint(
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: leaf,
      }),
      leaf,
    );
    const values = Object.fromEntries(["a", "b", "c"].map((key) => [key, key.repeat(200 * 1024)]));
    const readAfter = async (append: () => Promise<string | undefined>, times = 1) => {
      for (let index = 0; index < times; index++) {
        const appended = await append();
        assert(appended);
        leaf = appended;
      }
      const result = readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: leaf,
        checkpoint: saved,
      });
      saved = checkpoint(result, leaf);
      return result.store;
    };
    const saveLarge = () =>
      manager.appendCustomEntryAsync(customType, {
        set: values,
        delete: [],
        networkContent: { a: false, b: false, c: false },
      });
    const result = await readAfter(saveLarge);
    expect(result?.incremental).toBe(true);
    expect(result?.writes.get(null)?.get("c")).toEqual({ value: values.c, networkContent: false });

    const longTurn = () => manager.appendMessageAsync(makeUserMessage("x".repeat(200 * 1024), 2));
    expect((await readAfter(longTurn, 3))?.incremental).toBe(false);
    expect((await readAfter(saveLarge, 7))?.incremental).toBe(false);
  }));

it("reads only append work and rejects later checkpoints across branches and admission fences", () =>
  withSessionState("maintenance-checkpoint", async ({ scope }) => {
    const manager = await SessionManager.openAsync(scope);
    for (let index = 0; index < 16; index++) {
      await manager.appendCustomEntryAsync(
        customType,
        storeWrite(`${index}:` + "x".repeat(32 * 1024)),
      );
    }
    const oldLeaf = await manager.appendCustomEntryAsync(
      customType,
      storeWrite("before admission"),
    );
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const read = (leafEntryId: string | null, previous?: SessionTranscriptMaintenanceCheckpoint) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId,
        checkpoint: previous,
      });
    const first = read(oldLeaf);
    expect(first.store?.writes.get(null)?.get("key")).toEqual({
      value: "before admission",
      networkContent: true,
    });
    const saved = checkpoint(first, oldLeaf);
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["transcript"],
      (sql) => (/\btranscript_events\b/i.test(sql) ? "transcript" : null),
    );
    try {
      expect(read(oldLeaf, saved).store).toEqual({ writes: new Map(), incremental: true });
      expect(reads.textBytes.transcript).toBeLessThan(512);
      const user = await manager.appendMessageAsync(makeUserMessage("Current request", 2));
      assert(user);
      reads.textBytes.transcript = 0;
      const afterMessage = read(user, saved);
      expect(afterMessage.store).toEqual({ writes: new Map(), incremental: true });
      expect(reads.textBytes.transcript).toBeLessThan(2048);
      const anchor = readActiveTranscriptEntryAnchor({ ...scope, entryId: user });
      assert(anchor);
      const futureLeaf = await manager.appendCustomEntryAsync(
        customType,
        storeWrite("after admission"),
      );
      const future = read(futureLeaf, checkpoint(afterMessage, user));
      expect(future.store).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: "after admission", networkContent: true }]])],
        ]),
        incremental: true,
      });
      const fenced = runWithSessionTranscriptReadFence(
        { ...anchor, role: "user", logicalTurnId: "current" },
        () => read(oldLeaf, checkpoint(future, futureLeaf)),
      );
      expect(fenced.store).toEqual({
        writes: new Map([
          [null, new Map([["key", { value: "before admission", networkContent: true }]])],
        ]),
        incremental: false,
      });
      expect(fenced.version?.rawSeq).toBe(anchor.rawSeq - 1);
      expect(
        read(futureLeaf, checkpoint(fenced, oldLeaf)).store?.writes.get(null)?.get("key"),
      ).toEqual({
        value: "after admission",
        networkContent: true,
      });
      await manager.branchAsync(oldLeaf);
      const branchLeaf = await manager.appendCustomEntryAsync(customType, {
        set: { branch: "selected" },
        delete: [],
        networkContent: { branch: false },
      });
      const branch = read(branchLeaf, checkpoint(future, futureLeaf));
      expect(branch.store).toEqual({
        writes: new Map([
          [
            null,
            new Map([
              ["key", { value: "before admission", networkContent: true }],
              ["branch", { value: "selected", networkContent: false }],
            ]),
          ],
        ]),
        incremental: false,
      });
      for (let index = 0; index < 257; index++) {
        await manager.appendMessageAsync(makeUserMessage(`Unobserved turn ${index}`, index + 3));
      }
      const latestLeaf = await manager.appendCustomEntryAsync(
        customType,
        storeWrite("after long suffix"),
      );
      const exhausted = read(latestLeaf, checkpoint(branch, branchLeaf));
      expect(exhausted.store).toEqual({
        writes: new Map([
          [
            null,
            new Map([
              ["key", { value: "after long suffix", networkContent: true }],
              ["branch", { value: "selected", networkContent: false }],
            ]),
          ],
        ]),
        incremental: false,
      });
      await manager.appendLeafControlAsync({
        targetId: latestLeaf,
        appendParentId: oldLeaf,
        appendMode: "side",
      });
      expect(read(latestLeaf, checkpoint(exhausted, latestLeaf)).store).toEqual(exhausted.store);
    } finally {
      reads.restore();
    }
  }));

it("reads active-branch custom-branch and code-mode-store entries via index without full transcript scans", () =>
  withSessionState("indexed-custom-branch-maintenance", async ({ scope }) => {
    const events: Record<string, unknown>[] = [
      { type: "session", id: scope.sessionId, version: 3 },
      { type: "custom", id: "c1", parentId: null, customType, data: storeWrite("first") },
      { type: "custom", id: "other", parentId: "c1", customType: "other.custom", data: { ok: 1 } },
    ];
    let parentId = "other";
    for (let i = 0; i < 60; i++) {
      const id = `msg-${i}`;
      events.push(
        messageEvent(id, parentId, {
          role: "toolResult",
          toolCallId: `call-${i}`,
          toolName: "exec",
          isError: false,
          content: [{ type: "text", text: `unrelated payload ${i} `.repeat(1024) }],
        }),
      );
      parentId = id;
    }
    events.push({ type: "custom", id: "c2", parentId, customType, data: storeWrite("second") });
    const leafId = "leaf-msg";
    events.push(messageEvent(leafId, "c2", makeUserMessage("done", 1)));
    await replaceTranscriptEvents(scope, events);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const navigationSpy = vi.spyOn(reportReader, "readTranscriptReportNavigation");
    try {
      const storeResult = readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId: leafId,
      });
      expect(storeResult.store?.writes.get(null)?.get("key")?.value).toBe("second");
      expect(navigationSpy).not.toHaveBeenCalled();

      const branchResult = readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        leafEntryId: leafId,
        customType,
      });
      expect(branchResult.events?.map((entry) => (isRecord(entry) ? entry.id : undefined))).toEqual(
        ["c1", "c2"],
      );
      expect(navigationSpy).not.toHaveBeenCalled();

      const nullResult = readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        leafEntryId: null,
        customType,
      });
      expect(nullResult.events).toEqual([]);
      expect(navigationSpy).not.toHaveBeenCalled();

      // Forked transcript falls back to full navigation and returns the sibling branch.
      await replaceTranscriptEvents(scope, [
        ...events.slice(0, 3),
        { type: "custom", id: "off-path", parentId: "c1", customType, data: storeWrite("off") },
        ...events.slice(3),
      ]);
      const offPathResult = readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        leafEntryId: "off-path",
        customType,
      });
      expect(
        offPathResult.events?.map((entry) => (isRecord(entry) ? entry.id : undefined)),
      ).toEqual(["c1", "off-path"]);
      expect(navigationSpy).toHaveBeenCalledTimes(1);
    } finally {
      navigationSpy.mockRestore();
    }
  }));

it("falls back when an active custom-branch prefix crosses a missing parent", () =>
  withSessionState("indexed-custom-branch-missing-parent", async ({ scope }) => {
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      { type: "custom", id: "c1", parentId: null, customType, data: storeWrite("first") },
      messageEvent("orphan", "missing-parent", makeUserMessage("detached", 1)),
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const storeResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "code-mode-store",
      leafEntryId: "orphan",
    });
    expect(storeResult.store?.writes.size).toBe(0);
    const branchResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "custom-branch",
      leafEntryId: "orphan",
      customType,
    });
    expect(branchResult.events).toEqual([]);
  }));

it("defers decoding hintless compressed custom entries until ordered replay", () =>
  withSessionState("indexed-custom-branch-hintless-defer", async ({ scope }) => {
    const body = "durable Code Mode value ".repeat(512);
    const first = {
      type: "custom",
      id: "first",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType,
      data: storeWrite(body),
    };
    const hintlessOther = {
      type: "custom",
      id: "hintless-other",
      parentId: first.id,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: "other.custom",
      data: { body },
    };
    const hintlessCorrupt = {
      type: "custom",
      id: "hintless-corrupt",
      parentId: hintlessOther.id,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType: "other.custom",
      data: { body },
    };
    const leaf = messageEvent("leaf", hintlessCorrupt.id, makeUserMessage("done", 1));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      hintlessOther,
      hintlessCorrupt,
      leaf,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);
    const stripHint = (event: unknown) => {
      const payload = prepareTranscriptPayload(database.db, JSON.stringify(event));
      expect(payload.event_json).toBeNull();
      assert(payload.navigation_json);
      const nav: unknown = JSON.parse(payload.navigation_json);
      assert(isRecord(nav) && isRecord(nav.navigation));
      delete nav.navigation.customType;
      return { ...payload, navigation_json: JSON.stringify(nav) };
    };
    update({
      ...prepareTranscriptPayload(
        database.db,
        JSON.stringify({
          ...first,
          data: { ...first.data, networkContent: { key: "invalid" } },
        }),
      ),
      seq: 1,
    });
    update({ ...stripHint(hintlessOther), seq: 2 });
    update({ ...stripHint(hintlessCorrupt), event_zstd: Buffer.from([1, 2, 3]), seq: 3 });

    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["bodies"],
      (sql) => (sql.includes("openclaw_transcript_payload_decode") ? "bodies" : null),
    );
    try {
      expect(() =>
        readSessionTranscriptMaintenance(database, scope, {
          operation: "code-mode-store",
          leafEntryId: leaf.id,
        }),
      ).toThrow("invalid content provenance");
      expect(reads.counts.bodies).toBe(1);
      expect(reads.rowCounts.bodies).toBe(1);

      update({ ...prepareTranscriptPayload(database.db, JSON.stringify(first)), seq: 1 });
      reads.counts.bodies = 0;
      reads.rowCounts.bodies = 0;
      const branchResult = readSessionTranscriptMaintenance(database, scope, {
        operation: "custom-branch",
        leafEntryId: hintlessOther.id,
        customType,
      });
      expect(branchResult.events).toEqual([first]);
      expect(reads.rowCounts.bodies).toBe(2);
    } finally {
      reads.restore();
    }
  }));

it("ignores opaque numeric-timestamp custom records during indexed replay", () =>
  withSessionState("indexed-custom-branch-opaque-record", async ({ scope }) => {
    const valid = {
      type: "custom",
      id: "c1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType,
      data: storeWrite("first"),
    };
    const opaque = {
      type: "custom",
      id: "opaque-custom",
      parentId: valid.id,
      timestamp: 25,
      customType,
      data: storeWrite("second"),
    };
    const leaf = messageEvent("leaf", opaque.id, makeUserMessage("done", 1));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      valid,
      opaque,
      leaf,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const storeResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "code-mode-store",
      leafEntryId: leaf.id,
    });
    expect(storeResult.store?.writes.get(null)?.get("key")?.value).toBe("first");
    const branchResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "custom-branch",
      leafEntryId: leaf.id,
      customType,
    });
    expect(branchResult.events).toEqual([valid]);
  }));

it("falls back when an opaque reset hides a raw parent fork on the active projection", () =>
  withSessionState("indexed-custom-branch-opaque-reset-fork", async ({ scope }) => {
    const first = {
      type: "custom",
      id: "A",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType,
      data: storeWrite("first"),
    };
    const second = {
      type: "custom",
      id: "B",
      parentId: first.id,
      timestamp: "2026-01-01T00:00:00.000Z",
      customType,
      data: storeWrite("second"),
    };
    const opaqueReset = {
      type: "reset",
      id: "R",
      parentId: second.id,
      timestamp: "2026-01-01T00:00:00.000Z",
    };
    const leaf = messageEvent("M", first.id, makeUserMessage("forked", 1));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      first,
      second,
      opaqueReset,
      leaf,
    ]);
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const storeResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "code-mode-store",
      leafEntryId: leaf.id,
    });
    expect(storeResult.store?.writes.get(null)?.get("key")?.value).toBe("first");
    const branchResult = readSessionTranscriptMaintenance(database, scope, {
      operation: "custom-branch",
      leafEntryId: leaf.id,
      customType,
    });
    expect(branchResult.events).toEqual([first]);
  }));

it("matches full-navigation replay across generated chats with opaque entries, missing parents, forks, resets, and hintless compressed entries", () =>
  withSessionState("indexed-custom-branch-parity-fuzz", async ({ scope }) => {
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const update = createTranscriptPayloadUpdater(database.db, scope.sessionId);

    const readMainWalk = (leafEntryId: string | null) => {
      const candidates = new Set<number>();
      const navigation = reportReader.readTranscriptReportNavigation(
        database,
        scope.sessionId,
        undefined,
        { type: customType, candidates },
      );
      const storeSeqs = navigation.customBranchSequences(leafEntryId, candidates);
      const storeEvents = storeSeqs
        ? reportReader.readTranscriptReportEvents(database, scope.sessionId, storeSeqs)
        : undefined;
      const storeWrites = storeEvents ? collectCodeModeStoreWrites(storeEvents, false) : undefined;
      const branchEvents = navigation.readCustomBranch(leafEntryId, customType, (seq) =>
        candidates.has(seq)
          ? reportReader.readTranscriptReportEvent(database, scope.sessionId, seq)
          : undefined,
      );
      return {
        storeWrites,
        branchIds: branchEvents
          ? [...branchEvents].map((entry) => (isRecord(entry) ? entry.id : undefined))
          : undefined,
      };
    };

    // Seeded deterministic PRNG (mulberry32) so every case is reproducible.
    const makeRng = (seed: number) => {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    const bigBody = "compressed payload ".repeat(512);
    const mismatches: string[] = [];

    for (let seed = 1; seed <= 80; seed++) {
      const rand = makeRng(seed);
      const events: Record<string, unknown>[] = [
        { type: "session", id: scope.sessionId, version: 3 },
      ];
      const knownIds: string[] = [];
      const hintlessSeqs: number[] = [];
      let prevId: string | null = null;

      const count = 8 + Math.floor(rand() * 14);
      for (let i = 0; i < count; i++) {
        const id = `e${seed}_${i}`;
        const pickParent = (): string | null => {
          const r = rand();
          if (knownIds.length === 0 || r < 0.08) {
            return null;
          }
          if (r < 0.16) {
            return `missing-${seed}-${i}`;
          }
          if (r < 0.42) {
            return knownIds[Math.floor(rand() * knownIds.length)]!;
          }
          return prevId;
        };
        const parentId = pickParent();
        const kindRoll = rand();
        let entry: Record<string, unknown>;
        if (kindRoll < 0.24) {
          // Canonical Code Mode custom write (sometimes large/compressed + hintless)
          const large = rand() < 0.25;
          entry = {
            type: "custom",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            customType,
            data: {
              set: { [`k${i}`]: large ? `${bigBody}${id}` : id },
              delete: [],
              networkContent: { [`k${i}`]: false },
            },
          };
          if (large && rand() < 0.5) {
            hintlessSeqs.push(events.length);
          }
        } else if (kindRoll < 0.34) {
          // Canonical other custom entry (sometimes large/compressed + hintless)
          const large = rand() < 0.3;
          entry = {
            type: "custom",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            customType: "other.custom",
            data: { value: large ? bigBody : id },
          };
          if (large && rand() < 0.5) {
            hintlessSeqs.push(events.length);
          }
        } else if (kindRoll < 0.52) {
          // Canonical user message
          entry = messageEvent(id, parentId, makeUserMessage(`msg ${i}`, i + 1));
        } else if (kindRoll < 0.64) {
          // Opaque incomplete toolResult (missing toolCallId/toolName/isError)
          entry = messageEvent(id, parentId, {
            role: "toolResult",
            content: [{ type: "text", text: `opaque tool ${i}` }],
          });
        } else if (kindRoll < 0.72) {
          // Opaque numeric-timestamp custom record
          entry = {
            type: "custom",
            id,
            parentId,
            timestamp: 25 + i,
            customType,
            data: {
              set: { [`opaque_${i}`]: id },
              delete: [],
              networkContent: { [`opaque_${i}`]: false },
            },
          };
        } else if (kindRoll < 0.8) {
          // Canonical or opaque reset entry
          entry = {
            type: "reset",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            ...(rand() < 0.7 ? { reason: "new" } : {}),
            firstKeptEntryId: knownIds.length > 0 ? knownIds[knownIds.length - 1] : id,
          };
        } else if (kindRoll < 0.88) {
          // Leaf control (valid or invalid target)
          const targetId =
            knownIds.length === 0 || rand() < 0.2
              ? null
              : rand() < 0.2
                ? `missing-target-${i}`
                : knownIds[Math.floor(rand() * knownIds.length)]!;
          entry = {
            type: "leaf",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            targetId,
          };
        } else if (kindRoll < 0.94) {
          // Orphan or valid label
          const targetId =
            knownIds.length > 0 && rand() < 0.5
              ? knownIds[Math.floor(rand() * knownIds.length)]!
              : `missing-label-${i}`;
          entry = {
            type: "label",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            targetId,
            label: `lbl-${i}`,
          };
        } else {
          // Side-append custom write
          entry = {
            type: "custom",
            id,
            parentId,
            timestamp: "2026-01-01T00:00:00.000Z",
            appendMode: "side",
            customType,
            data: {
              set: { [`side_${i}`]: id },
              delete: [],
              networkContent: { [`side_${i}`]: false },
            },
          };
        }
        events.push(entry);
        knownIds.push(id);
        prevId = id;
      }

      await replaceTranscriptEvents(scope, events);
      for (const seq of hintlessSeqs) {
        const payload = prepareTranscriptPayload(database.db, JSON.stringify(events[seq]));
        if (payload.event_json === null && payload.navigation_json) {
          const nav: unknown = JSON.parse(payload.navigation_json);
          if (isRecord(nav) && isRecord(nav.navigation)) {
            delete nav.navigation.customType;
            update({ ...payload, navigation_json: JSON.stringify(nav), seq });
          }
        }
      }

      const testLeaves: Array<string | null> = [
        null,
        knownIds[knownIds.length - 1] ?? null,
        knownIds[Math.floor(knownIds.length / 2)] ?? null,
      ];
      for (const leafId of testLeaves) {
        const expected = readMainWalk(leafId);
        const actualStore = readSessionTranscriptMaintenance(database, scope, {
          operation: "code-mode-store",
          leafEntryId: leafId,
        }).store?.writes;
        const actualBranch = readSessionTranscriptMaintenance(database, scope, {
          operation: "custom-branch",
          leafEntryId: leafId,
          customType,
        }).events?.map((entry) => (isRecord(entry) ? entry.id : undefined));

        const expectedStoreJson = JSON.stringify(
          expected.storeWrites
            ? [...expected.storeWrites.entries()].map(([k, v]) => [k, [...v.entries()]])
            : null,
        );
        const actualStoreJson = JSON.stringify(
          actualStore ? [...actualStore.entries()].map(([k, v]) => [k, [...v.entries()]]) : null,
        );
        if (
          expectedStoreJson !== actualStoreJson ||
          JSON.stringify(expected.branchIds ?? null) !== JSON.stringify(actualBranch ?? null)
        ) {
          mismatches.push(
            `seed=${seed} leaf=${String(leafId)} storeExpected=${expectedStoreJson} storeActual=${actualStoreJson} branchExpected=${JSON.stringify(expected.branchIds)} branchActual=${JSON.stringify(actualBranch)}`,
          );
          break;
        }
      }
    }
    expect(mismatches).toEqual([]);
  }));

it("replays a rewound chat from the index and keeps the full read when a return is unclear", () =>
  withSessionState("indexed-custom-branch-rewind", async ({ scope }) => {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const entry = (id: string, parentId: string | null, value: string) => ({
      type: "custom",
      id,
      parentId,
      timestamp,
      customType,
      data: storeWrite(value),
    });
    const message = (id: string, parentId: string | null) =>
      messageEvent(id, parentId, makeUserMessage(id, 1));
    const header = { type: "session", id: scope.sessionId, version: 3 };
    const rewind = { type: "leaf", id: "rewind", parentId: "dropped", timestamp, targetId: "kept" };
    const start = [header, entry("kept", null, "kept")];
    const abandoned = [message("aside", "kept"), entry("dropped", "aside", "dropped")];
    const returnThrough = (...markers: Record<string, unknown>[]) => [
      ...start,
      ...abandoned,
      ...markers,
      message("next", "kept"),
    ];
    const reset = {
      type: "reset",
      id: "reset",
      parentId: "kept",
      timestamp,
      reason: "new",
      firstKeptEntryId: "kept",
    };
    const label = { type: "label", id: "label", parentId: "dropped", timestamp, targetId: "kept" };
    const database = openOpenClawAgentDatabase({ agentId: scope.agentId, path: scope.storePath });
    const navigationSpy = vi.spyOn(reportReader, "readTranscriptReportNavigation");
    const read = (leafEntryId: string) =>
      readSessionTranscriptMaintenance(database, scope, {
        operation: "code-mode-store",
        leafEntryId,
      })
        .store?.writes.get(null)
        ?.get("key")?.value;
    try {
      await replaceTranscriptEvents(scope, [
        ...returnThrough(rewind),
        message("aside-again", "next"),
        { ...rewind, id: "rewind-again", parentId: "aside-again", targetId: "next" },
        message("last", "next"),
      ]);
      expect(read("last")).toBe("kept");
      await replaceTranscriptEvents(scope, [
        header,
        entry("dropped", null, "dropped"),
        { ...rewind, targetId: null },
        message("next", null),
      ]);
      expect(read("next")).toBeUndefined();
      expect(navigationSpy).not.toHaveBeenCalled();

      const side = { ...message("side", "kept"), appendMode: "side" };
      const selectSide = { ...rewind, parentId: "side", targetId: "side" };
      await replaceTranscriptEvents(scope, [
        ...start,
        message("skipped", "kept"),
        side,
        selectSide,
        message("next", "side"),
      ]);
      expect(read("next")).toBe("kept");
      expect(navigationSpy).not.toHaveBeenCalled();

      for (const [name, events, damage] of [
        ["no rewind marker", returnThrough()],
        [
          "ordinary sibling",
          [
            ...start,
            message("skipped", "kept"),
            message("side", "kept"),
            selectSide,
            message("next", "side"),
          ],
        ],
        ["unselected side", [...start, message("skipped", "kept"), side, message("next", "side")]],
        ["label", returnThrough(label, rewind)],
        ["reset", [...start, reset, rewind, message("next", "kept")]],
        ["append parent", returnThrough({ ...rewind, appendParentId: "kept" })],
        ["side mode", returnThrough({ ...rewind, appendMode: "side" })],
        ["missing identity", returnThrough(rewind), "aside"],
        [
          "padded write ID",
          [
            header,
            entry(" write ", null, "write"),
            message("kept", "write"),
            ...abandoned,
            rewind,
            message("next", "kept"),
          ],
        ],
      ] as const) {
        await replaceTranscriptEvents(scope, [...events]);
        if (damage) {
          executeSqliteQuerySync(
            database.db,
            getSessionKysely(database.db)
              .deleteFrom("transcript_event_identities")
              .where("session_id", "=", scope.sessionId)
              .where("event_id", "=", damage),
          );
        }
        navigationSpy.mockClear();
        read("next");
        expect(navigationSpy, name).toHaveBeenCalledTimes(1);
      }
    } finally {
      navigationSpy.mockRestore();
    }
  }));
