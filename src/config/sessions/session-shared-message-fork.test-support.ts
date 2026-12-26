import { expect } from "vitest";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow, writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { mutateSqliteSessionAtMessageInTransaction } from "./session-accessor.sqlite-message-cut.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  transcriptScope,
  type WithTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { messageEvent } from "./transcript-message.test-support.js";
import { withNewTranscriptStorage } from "./transcript-storage-policy.js";
import { assertTranscriptV2Coverage } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function rewoundHistory(sessionId: string, next: () => number) {
  const events: TranscriptEvent[] = [{ type: "session", version: 3, id: sessionId }];
  const users: string[] = [];
  let tip: string | null = null;
  const turns = 3 + Math.floor(next() * 12);
  for (let turn = 0; turn < turns; turn++) {
    for (const role of ["user", "assistant"]) {
      const id = role + "-" + String(turn);
      events.push(messageEvent(id, tip, { role, content: role + " text " + String(turn) }));
      tip = id;
    }
    users.push("user-" + String(turn));
    if (next() < 0.25) {
      const targetId = "assistant-" + String(Math.floor(next() * (turn + 1)));
      const id = "leaf-" + String(turn);
      events.push({
        type: "leaf",
        id,
        parentId: tip,
        targetId,
        timestamp: new Date(1e12).toISOString(),
      });
      tip = targetId;
    } else if (next() < 0.15) {
      const id = "compaction-" + String(turn);
      events.push({
        type: "compaction",
        id,
        parentId: tip,
        summary: "summary",
        firstKeptEntryId: "user-" + String(turn),
        tokensBefore: 10,
        timestamp: new Date(1e12).toISOString(),
        ...(next() < 0.5 ? { details: { qualityDegraded: true } } : {}),
      });
      tip = id;
    }
  }
  const parents = new Map(
    events.map((event) => {
      const { id, parentId } = event as { id: string; parentId?: string | null };
      return [id, parentId ?? null];
    }),
  );
  const active: string[] = [];
  for (let id = tip; id; id = parents.get(id) ?? null) {
    if (users.includes(id)) {
      active.push(id);
    }
  }
  return { events, users, active };
}

const FULL_SEEDS = 120;

export async function compareSharedMessageForks(
  withTranscriptDatabase: WithTranscriptDatabase,
  seeds: number,
): Promise<void> {
  const seen = { shared: 0, skipped: 0, refused: 0 };
  await withTranscriptDatabase("root", async ({ database, scope }) => {
    const transact = <T>(run: () => T) => runSqliteImmediateTransactionSync(database.db, run);
    for (let seed = 1; seed <= seeds; seed++) {
      const next = random(seed);
      const parent = transcriptScope(scope.env, "parent-" + String(seed), database.path);
      const { events, users, active } = rewoundHistory(parent.sessionId, next);
      const entry = { sessionId: parent.sessionId, lifecycleRevision: "one", updatedAt: 1 };
      transact(() => {
        appendTranscriptEventsInTransaction(database, parent, events, { transcriptStorage: "v2" });
        writeSessionEntry(database, parent.sessionKey, entry);
        reconcileSessionTranscriptIndexInTransaction(database.db, parent.sessionId);
      });
      const before = loadTranscriptEventsFromDatabase(database, parent.sessionId);
      const choices = seed % 4 && active.length ? active : users;
      const entryId = choices[Math.floor(next() * choices.length)]!;
      const fork = (kind: "shared" | "copied") => {
        const targetKey = "agent:main:" + kind + "-" + String(seed);
        const result = withNewTranscriptStorage(kind === "shared" ? "v2" : "v1", () =>
          transact(() =>
            mutateSqliteSessionAtMessageInTransaction(database, parent, {
              canonicalSourceKey: parent.sessionKey,
              entryId,
              expectedState: { sessionId: entry.sessionId, lifecycleRevision: "one" },
              mode: "fork",
              sourceKey: parent.sessionKey,
              targetKey,
            }),
          ),
        );
        if (result.status !== "created") {
          return { status: result.status };
        }
        const child = { ...parent, sessionKey: targetKey, sessionId: result.entry.sessionId };
        const last = loadTranscriptEventsFromDatabase(database, child.sessionId).at(-1) as {
          id: string;
          type: string;
        };
        const read = () => {
          assertTranscriptV2Coverage(database.db, child.sessionId);
          const db = getTranscriptKysely<
            Pick<DB, "session_transcript_active_events" | "session_transcript_index_state">
          >(database.db);
          const [header, ...history] = loadTranscriptEventsFromDatabase(database, child.sessionId);
          const { id: _id, timestamp: _at, ...kept } = header as Record<string, unknown>;
          return {
            header: kept,
            history,
            active: executeSqliteQuerySync(
              database.db,
              db
                .selectFrom("session_transcript_active_events")
                .select(["active_position", "message_position", "context_eligible"])
                .where("session_id", "=", child.sessionId)
                .orderBy("active_position"),
            ).rows,
            state: executeSqliteQuerySync(
              database.db,
              db
                .selectFrom("session_transcript_index_state")
                .select([
                  "leaf_event_id",
                  "active_event_count",
                  "active_message_count",
                  "needs_rebuild",
                ])
                .where("session_id", "=", child.sessionId),
            ).rows,
          };
        };
        const forked = read();
        transact(() =>
          appendTranscriptEventsInTransaction(database, child, [
            messageEvent("next", last.type === "session" ? null : last.id, {
              role: "user",
              content: "after the fork",
            }),
          ]),
        );
        const stored = readSessionEntryRow(database, targetKey)?.entry;
        return {
          status: result.status,
          editorText: "editorText" in result ? result.editorText : undefined,
          degraded: stored?.compactionQualityDegraded,
          forkSource: stored?.forkSource,
          forked,
          continued: read(),
          ranges: database.db
            .prepare("SELECT count(*) AS n FROM transcript_v2_ranges WHERE session_id = ?")
            .get(child.sessionId)?.n,
          gaps: database.db
            .prepare("SELECT count(*) AS n FROM transcript_v2_gaps WHERE session_id = ?")
            .get(child.sessionId)?.n,
        };
      };
      const { ranges, gaps, ...shared } = { ranges: 0, gaps: 0, ...fork("shared") };
      const {
        ranges: copiedRanges,
        gaps: _gaps,
        ...copied
      } = { ranges: 0, gaps: 0, ...fork("copied") };
      const label = "seed " + String(seed) + " " + entryId;
      expect(shared, label).toEqual(copied);
      expect(copiedRanges, label).toBe(0);
      expect(loadTranscriptEventsFromDatabase(database, parent.sessionId), label).toEqual(before);
      if (shared.status !== "created") {
        seen.refused++;
      } else if (entryId !== "user-0") {
        expect(Number(ranges), label).toBeGreaterThan(0);
        seen.shared++;
        seen.skipped += Number(gaps) > 0 ? 1 : 0;
      }
    }
  });
  console.info("[shared-message-fork] " + JSON.stringify(seen));
  expect(seen.shared).toBeGreaterThan(Math.floor((15 * seeds) / FULL_SEEDS));
  expect(seen.skipped).toBeGreaterThan(Math.floor((5 * seeds) / FULL_SEEDS));
}
