import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { rewriteTranscriptEntriesInSessionManager } from "../../agents/embedded-agent-runner/transcript-rewrite.js";
import { withSessionCompactionEntryUsage } from "../../agents/sessions/session-compaction-persistence.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { loadTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import { readSessionCostUsageRollupRowsInDatabase } from "../../infra/session-cost-usage-cache.kernel.js";
import { scanMemoryUsageCostRollup } from "../../infra/session-cost-usage-rollup-scan.js";
import { createSqliteUsageSelection } from "../../infra/session-cost-usage-sqlite-selection.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../../sessions/compaction-attempt-receipt.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageMessage, usageReply } from "./usage.test-support.js";

type Totals = { totalTokens: number; totalCost: number; messages: number };
type Daily = Record<string, { tokens: number; cost: number }>;

async function withCompactedSession(
  label: string,
  run: (params: {
    manager: SessionManager;
    replyId: string;
    scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
    at: number;
    report: () => Promise<Totals>;
    daily: () => Promise<Daily>;
    recount: () => Promise<string[]>;
    usage: () => Promise<SessionsUsageResult>;
  }) => Promise<void>,
  receipt: "before-reply" | "after-compaction" = "after-compaction",
) {
  const sessionRows = createResidentSessionRowReader();
  onTestFinished(() => sessionRows.dispose());
  const uncached = vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
  onTestFinished(() => uncached.mockRestore());
  await withOpenClawTestState({ label }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    const sessionId = label;
    const scope = {
      agentId: "main",
      sessionKey: `agent:main:dashboard:${sessionId}`,
      sessionId,
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
    };
    const at = Date.now() - 3_600_000;
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: at });
    ensureSessionUsageTables(openOpenClawAgentDatabase({ agentId: "main" }).db);
    const usage = async (): Promise<SessionsUsageResult> => {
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
      return payload as SessionsUsageResult;
    };
    const daily = async (): Promise<Daily> =>
      Object.fromEntries(
        (await usage()).aggregates.daily
          .filter((day) => day.tokens !== 0)
          .map((day) => [day.date, { tokens: day.tokens, cost: Number(day.cost.toFixed(6)) }]),
      );
    const report = async (): Promise<Totals> => {
      const { totals, aggregates } = await usage();
      return {
        totalTokens: totals.totalTokens,
        totalCost: Number(totals.totalCost.toFixed(6)),
        messages: aggregates.messages.total,
      };
    };
    const recount = async () => {
      const { db } = openOpenClawAgentDatabase({ agentId: "main" });
      const keys = new Set(
        (
          db.prepare("SELECT rollup_key AS key FROM session_usage_sources").all() as Array<{
            key: string;
          }>
        ).map(({ key }) => key),
      );
      expect(keys.size).toBeGreaterThan(0);
      const rebuildRows = readSessionCostUsageRollupRowsInDatabase(db).filter(({ key }) =>
        keys.has(key),
      );
      if (vi.isFakeTimers()) {
        vi.setSystemTime(Date.now() + 1_000);
      }
      db.prepare("UPDATE session_usage_sources SET applied_seq = NULL").run();
      expect(
        await refreshCostUsageCacheForAgent({
          config: getRuntimeConfig(),
          agentId: "main",
          rebuildRows,
          waitForRefresh: true,
        }),
      ).toBe("refreshed");
      const rescanned = new Map(
        readSessionCostUsageRollupRowsInDatabase(db).map((row) => [row.key, row.updatedAt]),
      );
      const prior = new Map(rebuildRows.map((row) => [row.key, row.updatedAt]));
      for (const key of keys) {
        expect(rescanned.get(key)).toBeGreaterThan(prior.get(key) ?? Number.NEGATIVE_INFINITY);
      }
      const rebuilt = db
        .prepare(
          `SELECT s.applied_seq AS appliedSeq, COUNT(q.source_id) AS quarters,
            SUM(q.total_tokens) AS totalTokens
          FROM session_usage_sources s LEFT JOIN session_usage_quarters q USING (source_id)
          GROUP BY s.source_id`,
        )
        .all() as Array<{
        appliedSeq: number | null;
        quarters: number;
        totalTokens: number | null;
      }>;
      expect(rebuilt.length).toBeGreaterThan(0);
      for (const source of rebuilt) {
        expect(source.appliedSeq).not.toBeNull();
        expect(source.quarters).toBeGreaterThan(0);
      }
      expect(rebuilt.reduce((sum, source) => sum + (source.totalTokens ?? 0), 0)).toBe(
        (await report()).totalTokens,
      );
      return [...keys];
    };

    const manager = await SessionManager.openAsync(scope);
    const userId = expectDefined(
      await manager.appendMessageAsync(makeUserMessage("first", at)),
      "first user message",
    );
    const appendReceipt = () =>
      manager.appendCustomEntryAsync(COMPACTION_ATTEMPT_CUSTOM_TYPE, {
        usage: usageMessage(50, at + 500, 0.05).usage,
        provider: "fixture",
        model: "usage-model",
      });
    if (receipt === "before-reply") {
      await appendReceipt();
    }
    const replyId = expectDefined(
      await manager.appendMessageAsync(usageMessage(100, at + 1_000)),
      "priced reply",
    );
    await withSessionCompactionEntryUsage(
      manager,
      {
        usage: usageMessage(1_000, at + 2_000, 0.5).usage,
        provider: "fixture",
        model: "usage-model",
      },
      () => manager.appendCompactionAsync("summary", userId, 500),
    );
    if (receipt === "after-compaction") {
      await appendReceipt();
    }
    await manager.appendMessageAsync(makeUserMessage("second", at + 3_000));
    await manager.appendMessageAsync(usageMessage(10, at + 4_000));
    await run({ manager, replyId, scope, at, report, daily, recount, usage });
  });
}

const rewriteReply = (manager: SessionManager, entryId: string, tokens: number) =>
  rewriteTranscriptEntriesInSessionManager({
    sessionManager: manager,
    replacements: [
      {
        entryId,
        message: {
          ...usageMessage(tokens, Date.now()),
          content: [{ type: "text", text: "Rewritten" }],
        },
      },
    ],
  });

type Scope = { agentId: string; sessionKey: string; sessionId: string; storePath: string };

async function forkChild(params: { scope: Scope; at: number; label: string }) {
  const parentEntry = await readSessionEntryReadOnlyInWorker(params.scope);
  assert(parentEntry);
  const sessionKey = `agent:main:dashboard:${params.label}`;
  const fork = await forkSessionFromParentTranscript({
    ...params.scope,
    parentEntry,
    parentSessionKey: params.scope.sessionKey,
    sessionKey,
  });
  assert(fork.status === "created");
  const child = { ...params.scope, sessionKey, sessionId: fork.transcript.sessionId };
  await upsertSessionEntryCore(child, { sessionId: child.sessionId, updatedAt: params.at + 5_000 });
  const manager = await SessionManager.openAsync(child);
  await manager.appendMessageAsync(makeUserMessage("child", params.at + 5_000));
  await manager.appendMessageAsync(usageMessage(7, params.at + 6_000));
  return { child, manager };
}

const chargeIds = (manager: SessionManager) => {
  const branch = manager.getBranch();
  const compaction = branch.filter((entry) => entry.type === "compaction");
  const receipts = branch.filter(
    (entry) => entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE,
  );
  expect(compaction).toHaveLength(1);
  expect(receipts).toHaveLength(1);
  return {
    compaction: compaction[0]!,
    receipt: receipts[0]!,
  };
};

const rewrittenReplyId = (manager: SessionManager, previous: string) => {
  const branch = manager.getBranch();
  const copy = branch.find(
    (entry) =>
      entry.type === "message" &&
      "supersedesEntryId" in entry &&
      entry.supersedesEntryId === previous,
  );
  assert(copy);
  return copy.id;
};

const perSession = async (usage: () => Promise<SessionsUsageResult>) =>
  Object.fromEntries(
    (await usage()).sessions.map((session) => [
      session.sessionId,
      session.usage
        ? {
            totalTokens: session.usage.totalTokens,
            totalCost: Number(session.usage.totalCost.toFixed(6)),
          }
        : null,
    ]),
  );

function selectorTotals(events: unknown[]) {
  const database = new DatabaseSync(":memory:");
  try {
    const selection = createSqliteUsageSelection(database);
    events.forEach((event, index) => selection.append(index + 1, event));
    let total = 0;
    for (const entry of selection.select("rollup").entries) {
      total += entry.usage?.total ?? 0;
    }
    return total;
  } finally {
    database.close();
  }
}

async function memoryTotals(sessionId: string, events: unknown[]) {
  const json = events.map((event) => JSON.stringify(event));
  const result = await scanMemoryUsageCostRollup({
    file: {
      kind: "sqlite",
      filePath: `memory-${sessionId}`,
      sourcePath: `memory-${sessionId}`,
      sessionId,
      size: json.reduce((bytes, row) => bytes + Buffer.byteLength(row), 0),
      mtimeMs: 1,
      maxSeq: json.length,
      eventCount: json.length,
    },
    events: json.map((eventJson, index) => ({ seq: index + 1, eventJson })),
    pricingFingerprint: "fixture",
    resolveCosts: async (pairs) => pairs.map(() => undefined),
  });
  return Object.values(result.rollup.buckets).reduce(
    (sum, bucket) => sum + bucket.totals.totalTokens,
    0,
  );
}

const combined = { totalTokens: 1_167, totalCost: 0.58, messages: 6 };

it("bills inherited summary charges once after two child rewrites copy them", async () => {
  await withCompactedSession(
    "compaction-summary-inherited-copies",
    async ({ scope, at, replyId, report, recount, usage }) => {
      const { child, manager } = await forkChild({
        scope,
        at,
        label: "compaction-summary-inherited-copies-child",
      });
      let previous = chargeIds(manager);
      let reply = replyId;
      for (let round = 0; round < 2; round += 1) {
        expect((await rewriteReply(manager, reply, 100)).changed).toBe(true);
        reply = rewrittenReplyId(manager, reply);
        const next = chargeIds(manager);
        expect(next.compaction.id).not.toBe(previous.compaction.id);
        expect(next.receipt.id).not.toBe(previous.receipt.id);
        expect([
          "supersedesEntryId" in next.compaction ? next.compaction.supersedesEntryId : undefined,
          "supersedesEntryId" in next.receipt ? next.receipt.supersedesEntryId : undefined,
        ]).toEqual([previous.compaction.id, previous.receipt.id]);
        previous = next;
      }
      const split = {
        [scope.sessionId]: { totalTokens: 1_160, totalCost: 0.57 },
        [child.sessionId]: { totalTokens: 7, totalCost: 0.01 },
      };
      const events = loadTranscriptEventsSync(child);
      const selectors = {
        sqlite: selectorTotals(events),
        memory: await memoryTotals(child.sessionId, events),
      };
      const live = { totals: await report(), sessions: await perSession(usage) };
      const keys = await recount();
      const rebuilt = { totals: await report(), sessions: await perSession(usage) };
      await SessionManager.openAsync(child);
      await SessionManager.openAsync(scope);
      const reopened = { totals: await report(), sessions: await perSession(usage) };
      expect(
        [scope.sessionId, child.sessionId].map((id) => keys.some((key) => key.includes(`:${id}:`))),
      ).toEqual([true, true]);
      expect(selectors).toEqual({ sqlite: 7, memory: 7 });
      expect(live.totals).toEqual(combined);
      for (const view of [rebuilt, reopened]) {
        expect(view).toEqual({ totals: combined, sessions: split });
      }
    },
  );
});
