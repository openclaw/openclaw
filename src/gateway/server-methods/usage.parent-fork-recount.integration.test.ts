import assert from "node:assert/strict";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { formatSqliteSessionFileMarker } from "../../config/sessions/legacy-sqlite-marker.js";
import {
  deleteSessionEntryLifecycle,
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import { readForkRecountCompleteInDatabase } from "../../infra/session-cost-usage-fork-recount.worker.js";
import { USAGE_COST_ROLLUP_SCOPE } from "../../infra/session-cost-usage-rollup-codec.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  ensureSessionUsageTables,
  type UsageTablesDatabase,
} from "../../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageMessage, usageReply } from "./usage.test-support.js";

type Totals = { totalTokens: number; totalCost: number; messages: number };

const sum = (...parts: Totals[]): Totals => ({
  totalTokens: parts.reduce((total, part) => total + part.totalTokens, 0),
  totalCost: Number(parts.reduce((total, part) => total + part.totalCost, 0).toFixed(6)),
  messages: parts.reduce((total, part) => total + part.messages, 0),
});

const turn = (totalTokens: number): Totals => ({ totalTokens, totalCost: 0.01, messages: 2 });
const PARENT = sum(turn(100), turn(10));
const CHILD_TURN = turn(7);
const NEW_TURN = turn(5);

const recountCases = ["archived", "live", "rediscovered"];

it.each(recountCases)("recounts %s forks once after an upgrade", async (kind) => {
  const label = "parent-fork-recount";
  const sessionRows = createResidentSessionRowReader();
  onTestFinished(() => sessionRows.dispose());
  const uncached = vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
  onTestFinished(() => uncached.mockRestore());
  await withOpenClawTestState({ label }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    const storePath = path.join(state.sessionsDir("main"), "sessions.json");
    const scope = {
      agentId: "main",
      sessionKey: `agent:main:dashboard:${label}`,
      sessionId: label,
      storePath,
    };
    const at = Date.now() - 3_600_000;
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: at });
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    ensureSessionUsageTables(db);
    const report = async (): Promise<Totals> => {
      const config = getRuntimeConfig();
      const projection = await sessionRows.ready();
      const [ok, payload, error] = usageReply(
        await invokeUsage(
          "sessions.usage",
          { projection: "overview", range: "7d", mode: "specific" },
          config,
          {
            context: bindSessionRowProjection(
              createDirectChatContext({ getRuntimeConfig: () => config }),
              () => projection,
            ),
          },
        ),
      );
      expect(ok, JSON.stringify(error)).toBe(true);
      // SAFETY: a successful sessions.usage reply carries a SessionsUsageResult.
      const { totals, aggregates } = payload as SessionsUsageResult;
      return {
        totalTokens: totals.totalTokens,
        totalCost: Number(totals.totalCost.toFixed(6)),
        messages: aggregates.messages.total,
      };
    };
    const refresh = async () => {
      await refreshCostUsageCacheForAgent({
        config: getRuntimeConfig(),
        agentId: "main",
        waitForRefresh: true,
      });
      return report();
    };
    const kysely = getNodeSqliteKysely<Pick<DB, "cache_entries" | "transcript_events">>(db);
    const usageRows = getNodeSqliteKysely<UsageTablesDatabase>(db);
    const source = (sessionId: string) =>
      executeSqliteQuerySync(
        db,
        usageRows
          .selectFrom("session_usage_sources")
          .select(["rollup_key", "rollup_updated_at", "rollup_facts", "applied_seq"])
          .where("session_id", "=", sessionId)
          .orderBy("rollup_key"),
      ).rows;
    const fork = async (name: string, updatedAt: number) => {
      const parentEntry = await readSessionEntryReadOnlyInWorker(scope);
      assert(parentEntry);
      const sessionKey = `${scope.sessionKey}-${name}`;
      const created = await forkSessionFromParentTranscript({
        ...scope,
        parentEntry,
        parentSessionKey: scope.sessionKey,
        sessionKey,
      });
      assert(created.status === "created");
      const forkScope = { ...scope, sessionKey, sessionId: created.transcript.sessionId };
      await upsertSessionEntryCore(forkScope, { sessionId: forkScope.sessionId, updatedAt });
      return forkScope;
    };
    const headerJson = (sessionId: string) => {
      const row = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("transcript_events")
          .select("event_json")
          .where("session_id", "=", sessionId)
          .where("seq", "=", 0),
      ).rows[0];
      assert(row?.event_json);
      return row.event_json;
    };
    const writeHeader = (sessionId: string, eventJson: string) => {
      const written = executeSqliteQuerySync(
        db,
        kysely
          .updateTable("transcript_events")
          .set({ event_json: eventJson })
          .where("session_id", "=", sessionId)
          .where("seq", "=", 0),
      );
      expect(written.numAffectedRows).toBe(1n);
    };
    const countAsEarlierBuild = async (sessionIds: string[]) => {
      for (const sessionId of sessionIds) {
        expect(source(sessionId).map((row) => row.applied_seq)).not.toContain(null);
        const released = executeSqliteQuerySync(
          db,
          usageRows
            .updateTable("session_usage_sources")
            .set({ applied_seq: null })
            .where("session_id", "=", sessionId),
        );
        expect(released.numAffectedRows).toBeGreaterThan(0n);
      }
      for (const sessionId of sessionIds) {
        const { inheritedThrough, ...header } = JSON.parse(headerJson(sessionId)) as Record<
          string,
          unknown
        >;
        expect(inheritedThrough).toBeDefined();
        writeHeader(sessionId, JSON.stringify(header));
        const dropped = executeSqliteQuerySync(
          db,
          kysely
            .deleteFrom("cache_entries")
            .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
            .where("key", "like", `%${sessionId}%`),
        );
        expect(dropped.numAffectedRows).toBe(1n);
      }
      const totals = await refresh();
      for (const sessionId of sessionIds) {
        expect(source(sessionId).map((row) => row.applied_seq)).not.toContain(null);
      }
      return totals;
    };

    const clearMarker = () => {
      executeSqliteQuerySync(
        db,
        kysely.deleteFrom("cache_entries").where("scope", "=", "session-cost-usage-fork-recount"),
      );
      expect(readForkRecountCompleteInDatabase(db)).toBe(false);
    };
    const parent = await SessionManager.openAsync(scope);
    await parent.appendMessageAsync(makeUserMessage("first", at));
    await parent.appendMessageAsync(usageMessage(100, at + 1_000));
    await parent.appendMessageAsync(makeUserMessage("second", at + 2_000));
    await parent.appendMessageAsync(usageMessage(10, at + 3_000));
    if (kind === "archived") {
      const archived = await fork("archived", at + 4_000);
      expect(await refresh()).toEqual(PARENT);
      const header = headerJson(archived.sessionId);
      expect(await countAsEarlierBuild([archived.sessionId])).toEqual(sum(PARENT, PARENT));
      writeHeader(archived.sessionId, header);
      await upsertSessionEntryCore(archived, { archivedAt: at + 5_000 });
      expect((await readSessionEntryReadOnlyInWorker(archived))?.archivedAt).toBe(at + 5_000);
      clearMarker();
      const afterSweep = await refresh();
      expect(readForkRecountCompleteInDatabase(db)).toBe(true);
      await upsertSessionEntryCore(archived, { archivedAt: undefined });
      const restored = await SessionManager.openAsync(archived);
      await restored.appendMessageAsync(makeUserMessage("restored", at + 6_000));
      await restored.appendMessageAsync(usageMessage(7, at + 7_000));
      expect(await report()).toEqual(sum(PARENT, CHILD_TURN));
      expect(await refresh()).toEqual(sum(PARENT, CHILD_TURN));
      expect(afterSweep).toEqual(PARENT);
      await cleanupSessionStateForTest({ stateDir: state.stateDir });
      const reopened = openOpenClawAgentDatabase({ agentId: "main" });
      expect(readForkRecountCompleteInDatabase(reopened.db)).toBe(true);
      expect(await refresh()).toEqual(sum(PARENT, CHILD_TURN));
      return;
    }
    const childScope = await fork("child", at + 4_000);
    const child = await SessionManager.openAsync(childScope);
    await child.appendMessageAsync(makeUserMessage("child", at + 4_000));
    await child.appendMessageAsync(usageMessage(7, at + 5_000));
    const deletedScope = await fork("deleted", at + 6_000);
    const siblingScope = await fork("sibling", at + 6_500);
    expect(await refresh()).toEqual(sum(PARENT, CHILD_TURN));
    const parentSource = source(scope.sessionId);
    expect(parentSource).not.toEqual([]);

    const liveForks = [childScope, siblingScope];
    const headers = liveForks.map((forkScope) => headerJson(forkScope.sessionId));
    const earlier = await countAsEarlierBuild([
      childScope.sessionId,
      siblingScope.sessionId,
      deletedScope.sessionId,
    ]);
    const inflated = sum(PARENT, PARENT, CHILD_TURN, PARENT, PARENT);
    expect(earlier).toEqual(inflated);
    liveForks.forEach((forkScope, index) => writeHeader(forkScope.sessionId, headers[index]!));
    await deleteSessionEntryLifecycle({
      agentId: "main",
      storePath,
      target: { canonicalKey: deletedScope.sessionKey, storeKeys: [deletedScope.sessionKey] },
      archiveTranscript: true,
      deleteTranscriptWithoutArchive: false,
    });
    clearMarker();
    expect(await report()).toEqual(inflated);

    await refreshCostUsageCacheForAgent({
      config: getRuntimeConfig(),
      agentId: "main",
      sessionFiles: [formatSqliteSessionFileMarker(childScope)],
      waitForRefresh: true,
    });
    expect(await report()).toEqual(inflated);
    expect(readForkRecountCompleteInDatabase(db)).toBe(false);

    const continuation: { files: string[]; forks?: string[] } = { files: [] };
    await refreshCostUsageCacheForAgent({
      config: getRuntimeConfig(),
      agentId: "main",
      background: true,
      maxFiles: 1,
      waitForRefresh: true,
      onRemaining: (files) => {
        continuation.files = files.map((file) => file.sessionFile);
      },
      onForkRecount: (forks) => {
        continuation.forks = forks;
      },
    });
    expect(continuation.forks).toHaveLength(1);
    expect(await report()).toEqual(sum(PARENT, PARENT, CHILD_TURN, PARENT));
    expect(readForkRecountCompleteInDatabase(db)).toBe(false);
    await refreshCostUsageCacheForAgent({
      config: getRuntimeConfig(),
      agentId: "main",
      ...(kind === "rediscovered"
        ? { background: true, maxFiles: 1 }
        : { sessionFiles: continuation.files }),
      forkRecount: continuation.forks,
      waitForRefresh: true,
    });
    const repaired = sum(PARENT, CHILD_TURN, PARENT);
    expect(await report()).toEqual(repaired);
    expect(source(scope.sessionId)).toEqual(parentSource);
    expect(readForkRecountCompleteInDatabase(db)).toBe(true);
    const childSource = source(childScope.sessionId);
    expect(await refresh()).toEqual(repaired);
    expect(source(childScope.sessionId)).toEqual(childSource);

    await child.appendMessageAsync(makeUserMessage("again", at + 7_000));
    await child.appendMessageAsync(usageMessage(5, at + 8_000));
    const withTurn = sum(repaired, NEW_TURN);
    expect(await report()).toEqual(withTurn);
    expect(await refresh()).toEqual(withTurn);

    const lateScope = await fork("late", at + 9_000);
    expect(await refresh()).toEqual(withTurn);
    const lateHeader = headerJson(lateScope.sessionId);
    const late = await countAsEarlierBuild([lateScope.sessionId]);
    expect(late).toEqual(sum(withTurn, PARENT));
    writeHeader(lateScope.sessionId, lateHeader);
    expect(await refresh()).toEqual(sum(withTurn, PARENT));
  });
});
