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
type SessionTotals = { totalTokens: number; messages: number };

// The parent spends 100 + 10 over two turns and the child 7 over one: each charge once.
const EXPECTED: Totals = { totalTokens: 117, totalCost: 0.03, messages: 6 };

async function withParentFork(
  label: string,
  run: (params: {
    at: number;
    child: SessionManager;
    childReplyId: string;
    parent: SessionManager;
    parentReplyId: string;
    secondReplyId: string;
    report: () => Promise<Totals>;
    reportSession: (sessionKey: string) => Promise<SessionTotals | undefined>;
    recount: () => Promise<unknown>;
    scope: { agentId: string; sessionKey: string; sessionId: string; storePath: string };
  }) => Promise<void>,
  options: { fillerTurns?: number } = {},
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
    const usage = async (params: Record<string, unknown>) => {
      const config = getRuntimeConfig();
      const projection = await sessionRows.ready();
      const [ok, payload, error] = usageReply(
        await invokeUsage("sessions.usage", { range: "7d", mode: "specific", ...params }, config, {
          context: bindSessionRowProjection(
            createDirectChatContext({ getRuntimeConfig: () => config }),
            () => projection,
          ),
        }),
      );
      expect(ok, JSON.stringify(error)).toBe(true);
      return payload as SessionsUsageResult;
    };
    const report = async (): Promise<Totals> => {
      const { totals, aggregates } = await usage({ projection: "overview" });
      return {
        totalTokens: totals.totalTokens,
        totalCost: Number(totals.totalCost.toFixed(6)),
        messages: aggregates.messages.total,
      };
    };
    const reportSession = async (sessionKey: string) => {
      const row = (await usage({ limit: 50 })).sessions.find((item) => item.key === sessionKey);
      return row?.usage
        ? { totalTokens: row.usage.totalTokens, messages: row.usage.messageCounts?.total ?? 0 }
        : undefined;
    };
    const recount = () =>
      refreshCostUsageCacheForAgent({
        config: getRuntimeConfig(),
        agentId: "main",
        waitForRefresh: true,
      });

    const parent = await SessionManager.openAsync(scope);
    for (let turn = 0; turn < (options.fillerTurns ?? 0); turn++) {
      await parent.appendMessageAsync(makeUserMessage(`filler ${turn}`, at - 1_000));
    }
    await parent.appendMessageAsync(makeUserMessage("first", at));
    const parentReplyId = await parent.appendMessageAsync(usageMessage(100, at + 1_000));
    assert(parentReplyId);
    await parent.appendMessageAsync(makeUserMessage("second", at + 2_000));
    const secondReplyId = await parent.appendMessageAsync(usageMessage(10, at + 3_000));
    assert(secondReplyId);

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
    await run({
      at,
      child,
      childReplyId,
      parent,
      parentReplyId,
      secondReplyId,
      report,
      reportSession,
      recount,
      scope,
    });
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

it("keeps a fork's copied history skipped across insert chunks", async () => {
  // Header and copied prefix exceed one 512-row insert chunk; filler turns carry no usage.
  const fillerTurns = 520;
  await withParentFork(
    "parent-fork-chunks",
    async ({ report, recount }) => {
      const expected = { ...EXPECTED, messages: EXPECTED.messages + fillerTurns };
      expect(await liveAndRecounted(report, recount)).toEqual([expected, expected]);
    },
    { fillerTurns },
  );
});

it("bills a branch copied from an inactive path once, live and after a recount", async () => {
  await withParentFork(
    "parent-fork-inactive-branch",
    async ({ at, parent, parentReplyId, secondReplyId, report, reportSession, recount, scope }) => {
      // The parent moves on from its first reply, leaving the second turn inactive.
      await parent.branchAsync(parentReplyId);
      await parent.appendMessageAsync(makeUserMessage("third", at + 6_000));
      await parent.appendMessageAsync(usageMessage(20, at + 7_000));
      // Replies of 100, 10 and 20 in the parent and 7 in the child, each $0.01 and each
      // billed once; every turn is a user message and a reply.
      const billed = { totalTokens: 137, totalCost: 0.04, messages: 8 };
      expect(await report()).toEqual(billed);
      const branchId = await parent.createBranchedSession(secondReplyId);
      assert(branchId);
      const branchScope = {
        ...scope,
        sessionKey: `${scope.sessionKey}-branch`,
        sessionId: branchId,
      };
      await upsertSessionEntryCore(branchScope, { sessionId: branchId, updatedAt: at + 8_000 });
      // The branch copies the parent's path to its inactive second turn. No provider call
      // happened, so the totals stay put.
      expect(await liveAndRecounted(report, recount)).toEqual([billed, billed]);
      // The source counts the shared prefix through its first reply, so the branch owns only
      // the copied second turn: one user message and the reply of 10.
      expect(await reportSession(branchScope.sessionKey)).toEqual({ totalTokens: 10, messages: 2 });
    },
  );
});
