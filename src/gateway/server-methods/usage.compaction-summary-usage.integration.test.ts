import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { rewriteTranscriptEntriesInSessionManager } from "../../agents/embedded-agent-runner/transcript-rewrite.js";
import { withSessionCompactionEntryUsage } from "../../agents/sessions/session-compaction-persistence.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import { readSessionCostUsageRollupRowsInDatabase } from "../../infra/session-cost-usage-cache.kernel.js";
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
    recount: () => Promise<void>;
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
          db
            .prepare("SELECT rollup_key AS key FROM session_usage_sources WHERE session_id = ?")
            .all(sessionId) as Array<{ key: string }>
        ).map(({ key }) => key),
      );
      expect(keys.size).toBeGreaterThan(0);
      const rebuildRows = readSessionCostUsageRollupRowsInDatabase(db).filter(({ key }) =>
        keys.has(key),
      );
      if (vi.isFakeTimers()) {
        vi.setSystemTime(Date.now() + 1_000);
      }
      db.prepare("UPDATE session_usage_sources SET applied_seq = NULL WHERE session_id = ?").run(
        sessionId,
      );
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
          WHERE s.session_id = ? GROUP BY s.source_id`,
        )
        .all(sessionId) as Array<{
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
    await run({ manager, replyId, scope, at, report, daily, recount });
  });
}

it("bills compaction summary requests once, when appended and after a full recount", async () => {
  await withCompactedSession("compaction-summary-usage", async ({ report, recount }) => {
    const expected = { totalTokens: 1_160, totalCost: 0.57, messages: 4 };
    expect(await report()).toEqual(expected);
    await recount();
    expect(await report()).toEqual(expected);
  });
});

const receiptsOf = (manager: SessionManager) =>
  manager
    .getBranch()
    .filter(
      (entry) => entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE,
    )
    .map((entry) => entry.id);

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

it("bills a rewritten compaction copy once and keeps an earlier receipt in place", async () => {
  await withCompactedSession(
    "compaction-summary-rewrite",
    async ({ manager, replyId, report, recount }) => {
      const receipts = receiptsOf(manager);
      expect(receipts).toHaveLength(1);
      const result = await rewriteReply(manager, replyId, 100);
      expect(result.changed).toBe(true);
      const branch = manager.getBranch();
      expect(branch.filter((entry) => entry.type === "compaction")).toEqual([
        expect.objectContaining({ usage: expect.objectContaining({ totalTokens: 1_000 }) }),
      ]);
      expect(receiptsOf(manager)).toEqual(receipts);

      const expected = { totalTokens: 1_160, totalCost: 0.57, messages: 4 };
      expect(await report()).toEqual(expected);
      await recount();
      expect(await report()).toEqual(expected);
    },
    "before-reply",
  );
});

it("bills a rewritten receipt copy once, live, after a recount and after a repeated rewrite", async () => {
  await withCompactedSession(
    "compaction-summary-receipt-copy",
    async ({ manager, replyId, report, recount }) => {
      const expected = { totalTokens: 1_160, totalCost: 0.57, messages: 4 };
      let [source] = receiptsOf(manager);
      let reply = replyId;
      for (let round = 0; round < 2; round++) {
        expect((await rewriteReply(manager, reply, 100)).changed).toBe(true);
        const [copy] = receiptsOf(manager);
        expect(copy).not.toBe(source);
        expect(manager.getEntry(copy!)).toMatchObject({ supersedesEntryId: source });
        expect(await report()).toEqual(expected);
        await recount();
        expect(await report()).toEqual(expected);
        source = copy;
        reply = manager
          .getBranch()
          .find((entry) => entry.type === "message" && entry.message.role === "assistant")!.id;
      }
    },
  );
});

it("bills rewritten summary charges on their original day across midnight", async () => {
  const day = 86_400_000;
  const charged = Date.UTC(2026, 11, 10, 23, 30);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(charged);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await withCompactedSession(
    "compaction-summary-midnight",
    async ({ manager, scope, daily, recount }) => {
      const expected = { "2026-12-10": { tokens: 1_160, cost: 0.57 } };
      expect(await daily()).toEqual(expected);
      let current = manager;
      for (let round = 1; round <= 2; round++) {
        const rewrittenAt = charged + round * day + 40 * 60_000;
        vi.setSystemTime(rewrittenAt);
        const reply = current
          .getBranch()
          .find((entry) => entry.type === "message" && entry.message.role === "assistant");
        assert(reply?.type === "message" && reply.message.role === "assistant");
        const result = await rewriteTranscriptEntriesInSessionManager({
          sessionManager: current,
          replacements: [
            {
              entryId: reply.id,
              message: {
                ...reply.message,
                content: [{ type: "text", text: `Rewritten ${round}` }],
              },
            },
          ],
        });
        expect(result.changed).toBe(true);
        const copies = current
          .getBranch()
          .filter(
            (entry) =>
              entry.type === "compaction" ||
              (entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE),
          );
        expect(copies.map((entry) => [entry.type, Date.parse(entry.timestamp)])).toEqual([
          ["compaction", rewrittenAt],
          ["custom", rewrittenAt],
        ]);
        expect(await daily()).toEqual(expected);
        await recount();
        expect(await daily()).toEqual(expected);
        current = await SessionManager.openAsync(scope);
        expect(await daily()).toEqual(expected);
      }
    },
  );
});
