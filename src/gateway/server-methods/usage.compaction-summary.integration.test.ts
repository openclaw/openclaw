import path from "node:path";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { rewriteTranscriptEntriesInSessionManager } from "../../agents/embedded-agent-runner/transcript-rewrite.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { COMPACTION_ATTEMPT_CUSTOM_TYPE } from "../../agents/usage.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
import { readSessionCostUsageRollupRowsInDatabase } from "../../infra/session-cost-usage-cache.kernel.js";
import { prepareSessionCostUsageRefreshLock } from "../../infra/session-cost-usage-cache.sqlite.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../../state/openclaw-agent-session-usage-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageMessage, usageReply } from "./usage.test-support.js";

it("bills a compaction summary once on its charge day across rewrites, recounts and forks", async () => {
  const day = 86_400_000;
  const charged = Date.UTC(2026, 11, 10, 23, 30);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(charged);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const sessionRows = createResidentSessionRowReader();
  onTestFinished(() => sessionRows.dispose());
  const uncached = vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
  onTestFinished(() => uncached.mockRestore());
  await withOpenClawTestState({ label: "compaction-summary-usage" }, async (state) => {
    await state.writeConfig({ plugins: { enabled: false } });
    await captureRuntimeConfigAsyncReader()();
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:summary-usage",
      sessionId: "summary-usage",
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: charged });
    const { db } = openOpenClawAgentDatabase({ agentId: "main" });
    ensureSessionUsageTables(db);
    const view = async () => {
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
      const { totals, aggregates } = payload as SessionsUsageResult;
      return {
        tokens: totals.totalTokens,
        cost: Number(totals.totalCost.toFixed(6)),
        messages: aggregates.messages.total,
        daily: Object.fromEntries(
          aggregates.daily.filter((d) => d.tokens !== 0).map((d) => [d.date, d.tokens]),
        ),
      };
    };
    const expectBilled = async (expected: Awaited<ReturnType<typeof view>>) => {
      expect(await view()).toEqual(expected);
      const rebuildRows = readSessionCostUsageRollupRowsInDatabase(db);
      vi.setSystemTime(Date.now() + 1_000);
      const refreshOwner = await prepareSessionCostUsageRefreshLock("main");
      await refreshOwner.acquire(true);
      try {
        db.prepare("UPDATE session_usage_sources SET applied_seq = NULL").run();
      } finally {
        await refreshOwner.release();
      }
      expect(
        await refreshCostUsageCacheForAgent({
          config: getRuntimeConfig(),
          agentId: "main",
          rebuildRows,
          waitForRefresh: true,
        }),
      ).toBe("refreshed");
      expect(await view()).toEqual(expected);
    };
    const rewriteReply = async (manager: SessionManager, at: number) => {
      vi.setSystemTime(at);
      const reply = manager
        .getBranch()
        .find((entry) => entry.type === "message" && entry.message.role === "assistant");
      assert(reply?.type === "message" && reply.message.role === "assistant");
      const result = await rewriteTranscriptEntriesInSessionManager({
        sessionManager: manager,
        replacements: [
          {
            entryId: reply.id,
            message: { ...reply.message, content: [{ type: "text", text: `Rewritten at ${at}` }] },
          },
        ],
      });
      expect(result.changed).toBe(true);
    };

    const manager = await SessionManager.openAsync(scope);
    await manager.appendMessageAsync(makeUserMessage("first", charged));
    await manager.appendMessageAsync(usageMessage(100, charged + 1_000));
    await manager.appendCustomEntryAsync(COMPACTION_ATTEMPT_CUSTOM_TYPE, {
      usage: usageMessage(1_000, charged, 0.5).usage,
      provider: "fixture",
      model: "usage-model",
      timestamp: charged + 2_000,
    });
    const parent = {
      tokens: 1_100,
      cost: 0.51,
      messages: 2,
      daily: { "2026-12-10": 1_100 },
    };
    await expectBilled(parent);

    for (const round of [1, 2]) {
      await rewriteReply(manager, charged + round * day);
      expect(
        manager
          .getBranch()
          .filter(
            (entry) =>
              entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE,
          )
          .map((entry) => "supersedesEntryId" in entry),
      ).toEqual([true]);
      await expectBilled(parent);
    }

    const parentEntry = await readSessionEntryReadOnlyInWorker(scope);
    assert(parentEntry);
    const fork = await forkSessionFromParentTranscript({
      ...scope,
      parentEntry,
      parentSessionKey: scope.sessionKey,
      sessionKey: "agent:main:dashboard:summary-usage-child",
    });
    assert(fork.status === "created");
    const child = {
      ...scope,
      sessionKey: "agent:main:dashboard:summary-usage-child",
      sessionId: fork.transcript.sessionId,
    };
    await upsertSessionEntryCore(child, { sessionId: child.sessionId, updatedAt: Date.now() });
    const childManager = await SessionManager.openAsync(child);
    await childManager.appendMessageAsync(makeUserMessage("child", Date.now()));
    await childManager.appendMessageAsync(usageMessage(7, Date.now()));
    await rewriteReply(childManager, Date.now() + 1_000);
    await expectBilled({
      tokens: 1_107,
      cost: 0.52,
      messages: 4,
      daily: { "2026-12-10": 1_100, "2026-12-12": 7 },
    });
  });
}, 30_000);
