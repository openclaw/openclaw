import path from "node:path";
import { expect, it, vi } from "vitest";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { resolveSqliteTranscriptScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-rewrite.js";
import { appendTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import {
  costRefreshLane,
  rotateDatabaseWorkers,
} from "../config/sessions/session-transcript-worker-resources.js";
import { CURRENT_SESSION_VERSION } from "../config/sessions/version.js";
import {
  type OpenClawAgentDatabase,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { refreshCostUsageCacheForAgent } from "./session-cost-usage-aggregation.js";
import { createUsageTranscriptEntry } from "./session-cost-usage-fixtures.test-support.js";
import { observeUsageWorkerReads } from "./session-cost-usage-worker-io.test-support.js";
import { loadSessionCostSummariesFromCache } from "./session-cost-usage.js";

it("scans each SQLite history once across aliases and worker restarts", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const agentId = "main";
      const database = openOpenClawAgentDatabase({ agentId });
      const store = path.join(state.stateDir, "agents", agentId, "sessions", "sessions.json");
      const seed = (sessionId: string, tokens: number) => {
        const scope = resolveSqliteTranscriptScope({
          agentId,
          sessionId,
          sessionKey: `agent:main:${sessionId}`,
          storePath: database.path,
        });
        runOpenClawAgentWriteTransaction(
          (owner) => {
            writeSessionEntry(owner, scope.sessionKey, { sessionId, updatedAt: 1 });
            appendTranscriptEventsInTransaction(
              owner,
              scope,
              [
                { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId },
                { ...createUsageTranscriptEntry(tokens), id: "first", parentId: null },
              ],
              { scheduleProjectionReconcile: false },
            );
          },
          { agentId, path: database.path },
        );
        return {
          file: formatSqliteSessionFileMarker({ agentId, sessionId, storePath: database.path }),
          alias: formatSqliteSessionFileMarker({ agentId, sessionId, storePath: store }),
        };
      };
      const control = seed("control", 1);
      const left = seed("left", 3);
      const right = seed("right", 7);
      const refresh = async (sessionFiles: string[]) => {
        await probe.clear();
        const onMissingTranscripts = vi.fn();
        const result = await refreshCostUsageCacheForAgent({
          agentId,
          sessionFiles,
          onMissingTranscripts,
        });
        expect(result).toBe("refreshed");
        expect(onMissingTranscripts).not.toHaveBeenCalled();
        const reads = await probe.read();
        expect(reads.some((read) => read.kind === "archive-query")).toBe(false);
        expect(reads.filter((read) => read.kind === "transcript-stats" && read.summary)).toEqual(
          [],
        );
        return reads.filter((read) => read.kind === "transcript-stats" && read.bounded).length;
      };

      const single = await refresh([control.file]);
      expect(single).toBeGreaterThan(0);
      expect(await refresh([left.alias, right.file, left.file])).toBe(2 * single);
      await rotateDatabaseWorkers(costRefreshLane);
      expect(await refresh([control.file, left.alias, right.file])).toBe(0);
      const cached = await loadSessionCostSummariesFromCache({
        agentId,
        sessions: [
          { sessionFile: control.file },
          { sessionFile: left.file },
          { sessionFile: right.file },
        ],
        requestRefresh: false,
      });
      expect(cached.summaries).toMatchObject([
        { totalTokens: 1 },
        { totalTokens: 3 },
        { totalTokens: 7 },
      ]);
    });
  });
}, 30_000);

it("skips statistics recounts when write-through advances, carries a rewrite, or fails", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const probe = await observeUsageWorkerReads(state.stateDir, []);
    await probe.run(async () => {
      const agentId = "main";
      const sessionId = "append";
      const { db, path: storePath } = openOpenClawAgentDatabase({ agentId });
      const scope = resolveSqliteTranscriptScope({
        agentId,
        sessionId,
        sessionKey: "agent:main:append",
        storePath,
      });
      const file = formatSqliteSessionFileMarker({ agentId, sessionId, storePath });
      const write = (run: (owner: OpenClawAgentDatabase) => void) =>
        runOpenClawAgentWriteTransaction(run, { agentId, path: storePath });
      const question = (index: number) => ({
        type: "message",
        id: `q-${index}`,
        parentId: index ? `q-${index - 1}` : null,
        timestamp: "2026-09-17T23:59:59Z",
        message: { role: "user", content: "question" },
      });
      const reply = (id: string, parentId: string, tokens: number) => ({
        ...createUsageTranscriptEntry(tokens),
        id,
        parentId,
      });
      const options = { scheduleProjectionReconcile: false };
      write((owner) => {
        writeSessionEntry(owner, scope.sessionKey, { sessionId, updatedAt: 1 });
        appendTranscriptEventsInTransaction(
          owner,
          scope,
          [
            { type: "session", version: CURRENT_SESSION_VERSION, id: sessionId },
            ...Array.from({ length: 127 }, (_, i) => question(i)),
            reply("first", "q-126", 3),
          ],
          options,
        );
      });
      const readStats = () =>
        db
          .prepare(
            `SELECT s.applied_seq AS appliedSeq, s.checkpoint_generation AS sourceGeneration,
                  json_extract(s.rollup_facts, '$.checkpoint.size') AS stored,
                  json_extract(s.rollup_facts, '$.checkpoint.maxSeq') AS maxSeq,
                  json_extract(s.rollup_facts, '$.checkpoint.eventCount') AS eventCount,
                  json_extract(s.rollup_facts, '$.checkpoint.generation') AS generation,
                  (SELECT generation FROM transcript_rewrite_watermarks WHERE session_id = s.session_id) AS liveGeneration,
                  (SELECT sum(total_tokens) FROM session_usage_quarters WHERE source_id = s.source_id) AS tokens,
                  (SELECT sum(coalesce(event_utf8_bytes, octet_length(event_json))) + count(*) - 1
                     FROM transcript_events WHERE session_id = s.session_id) AS actual
             FROM session_usage_sources s WHERE session_id = ?`,
          )
          .get(sessionId);
      const refresh = async () => {
        await rotateDatabaseWorkers(costRefreshLane);
        await probe.clear();
        expect(await refreshCostUsageCacheForAgent({ agentId, sessionFiles: [file] })).toBe(
          "refreshed",
        );
        const reads = await probe.read();
        expect(reads.filter((read) => read.kind === "transcript-stats" && read.summary)).toEqual(
          [],
        );
        const row = readStats();
        expect(row?.actual).toBeGreaterThan(0);
        expect(row?.stored).toBe(row?.actual);
        expect(row?.generation).toBe(row?.liveGeneration);
        return row;
      };
      expect(await refresh()).toMatchObject({ tokens: 3, maxSeq: 128, eventCount: 129 });
      write((owner) =>
        appendTranscriptEventsInTransaction(owner, scope, [reply("second", "first", 5)], options),
      );
      const beforeEdit = await refresh();
      const edited = question(1);
      write((owner) => {
        const generation = rewriteSqliteTranscriptEventRowsInTransaction(owner, scope, [
          {
            seq: 2,
            expectedEventJson: JSON.stringify(edited),
            event: { ...edited, message: { ...edited.message, content: "QUESTION" } },
          },
        ]);
        expect(generation).toBeDefined();
        appendTranscriptEventsInTransaction(owner, scope, [reply("third", "second", 11)], options);
      });
      const carried = readStats();
      expect(carried).toMatchObject({
        appliedSeq: 130,
        maxSeq: 129,
        generation: beforeEdit?.generation,
        sourceGeneration: carried?.liveGeneration,
      });
      expect(carried?.liveGeneration).not.toBe(beforeEdit?.generation);
      expect(await refresh()).toMatchObject({ tokens: 19, maxSeq: 130, eventCount: 131 });
      const first = question(0);
      write((owner) => {
        const generation = rewriteSqliteTranscriptEventRowsInTransaction(owner, scope, [
          {
            seq: 1,
            expectedEventJson: JSON.stringify(first),
            event: {
              ...first,
              message: { ...first.message, __openclaw: { steerTargetRunId: "steered" } },
            },
          },
        ]);
        expect(generation).toBeUndefined();
      });
      db.exec(`CREATE TRIGGER fail_usage BEFORE INSERT ON session_usage_quarters
        BEGIN SELECT RAISE(ABORT, 'usage test failure'); END`);
      try {
        write((owner) =>
          appendTranscriptEventsInTransaction(owner, scope, [reply("fourth", "third", 7)], options),
        );
      } finally {
        db.exec("DROP TRIGGER fail_usage");
      }
      await refresh();
      await refresh();
      const cached = await loadSessionCostSummariesFromCache({
        agentId,
        sessions: [{ sessionFile: file }],
        requestRefresh: false,
      });
      expect(cached.summaries).toMatchObject([{ totalTokens: 26 }]);
    });
  });
}, 30_000);
