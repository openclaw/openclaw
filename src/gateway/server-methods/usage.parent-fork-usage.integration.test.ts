import assert from "node:assert/strict";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { rewriteTranscriptEntriesInSessionManager } from "../../agents/embedded-agent-runner/transcript-rewrite.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import {
  forkSessionFromParentTranscript,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { refreshCostUsageCacheForAgent } from "../../infra/session-cost-usage-aggregation.js";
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

// The parent spends 100 + 10 over two turns and the child 7 over one: each charge once.
const EXPECTED: Totals = { totalTokens: 117, totalCost: 0.03, messages: 6 };

async function withParentFork(
  label: string,
  run: (params: {
    child: SessionManager;
    childReplyId: string;
    parentReplyId: string;
    report: () => Promise<Totals>;
    recount: () => Promise<unknown>;
  }) => Promise<void>,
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
    const scope = {
      agentId: "main",
      sessionKey: `agent:main:dashboard:${label}`,
      sessionId: label,
      storePath: path.join(state.sessionsDir("main"), "sessions.json"),
    };
    const at = Date.now() - 3_600_000;
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: at });
    ensureSessionUsageTables(openOpenClawAgentDatabase({ agentId: "main" }).db);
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
      const { totals, aggregates } = payload as SessionsUsageResult;
      return {
        totalTokens: totals.totalTokens,
        totalCost: Number(totals.totalCost.toFixed(6)),
        messages: aggregates.messages.total,
      };
    };
    const recount = () =>
      refreshCostUsageCacheForAgent({
        config: getRuntimeConfig(),
        agentId: "main",
        waitForRefresh: true,
      });

    const parent = await SessionManager.openAsync(scope);
    await parent.appendMessageAsync(makeUserMessage("first", at));
    const parentReplyId = await parent.appendMessageAsync(usageMessage(100, at + 1_000));
    assert(parentReplyId);
    await parent.appendMessageAsync(makeUserMessage("second", at + 2_000));
    await parent.appendMessageAsync(usageMessage(10, at + 3_000));

    const parentEntry = await readSessionEntryReadOnlyInWorker(scope);
    assert(parentEntry);
    const childKey = `agent:main:dashboard:${label}-child`;
    const fork = await forkSessionFromParentTranscript({
      ...scope,
      parentEntry,
      parentSessionKey: scope.sessionKey,
      sessionKey: childKey,
    });
    assert(fork.status === "created");
    const childScope = { ...scope, sessionKey: childKey, sessionId: fork.transcript.sessionId };
    await upsertSessionEntryCore(childScope, {
      sessionId: childScope.sessionId,
      updatedAt: at + 4_000,
    });
    const child = await SessionManager.openAsync(childScope);
    await child.appendMessageAsync(makeUserMessage("child", at + 4_000));
    const childReplyId = await child.appendMessageAsync(usageMessage(7, at + 5_000));
    assert(childReplyId);
    await run({ child, childReplyId, parentReplyId, report, recount });
  });
}

const rewriteReply = async (manager: SessionManager, entryId: string, tokens: number) => {
  const result = await rewriteTranscriptEntriesInSessionManager({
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
  expect(result.changed).toBe(true);
};

const liveAndRecounted = async (report: () => Promise<Totals>, recount: () => Promise<unknown>) => {
  const live = await report();
  await recount();
  return [live, await report()];
};

it("bills a parent fork's copied history once, live and after a full recount", async () => {
  await withParentFork("parent-fork-usage", async ({ report, recount }) => {
    expect(await liveAndRecounted(report, recount)).toEqual([EXPECTED, EXPECTED]);
  });
});

it("bills a forked child's rewrites of its own and copied turns once", async () => {
  await withParentFork(
    "parent-fork-rewrites",
    async ({ child, childReplyId, parentReplyId, report, recount }) => {
      await rewriteReply(child, childReplyId, 7);
      expect(await liveAndRecounted(report, recount)).toEqual([EXPECTED, EXPECTED]);
      // Rewriting copied history twice chains a copy of a copy of the parent's turn.
      let copied = parentReplyId;
      for (let round = 0; round < 2; round++) {
        await rewriteReply(child, copied, 100);
        copied = child
          .getBranch()
          .find((entry) => entry.type === "message" && entry.message.role === "assistant")!.id;
        expect(copied).not.toBe(parentReplyId);
        expect(await liveAndRecounted(report, recount)).toEqual([EXPECTED, EXPECTED]);
      }
    },
  );
});
