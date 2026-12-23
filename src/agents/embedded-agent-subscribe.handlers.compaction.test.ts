import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { listSessionStateEventsSince } from "../sessions/session-state-events.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { seedSessionStore } from "./embedded-agent-subscribe.compaction-test-helpers.js";
import {
  createStubSessionHarness,
  createSubscribedSessionHarness,
} from "./embedded-agent-subscribe.e2e-harness.js";
import reconcileSessionStoreCompactionCountAfterSuccess from "./embedded-agent-subscribe.handlers.compaction.runtime.js";
import {
  handleCompactionEnd,
  handleCompactionStart,
} from "./embedded-agent-subscribe.handlers.lifecycle.js";
import { createContext } from "./embedded-agent-subscribe.handlers.lifecycle.test-helpers.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import type { AgentMessage } from "./runtime/index.js";
import { createZeroUsageFixture } from "./test-helpers/usage-fixtures.js";
import { makeZeroUsageSnapshot } from "./usage.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-compaction-handler-");

function createCompactionContext(messages: AgentMessage[]): EmbeddedAgentSubscribeContext {
  const ctx = createContext(undefined);
  let compactionCount = 0;
  Object.assign(ctx.params, {
    runId: "run-test",
    session: Object.assign(createStubSessionHarness().session, { messages }),
    sessionPersistence: "detached",
    agentId: "test-agent",
  });
  Object.assign(ctx, {
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    incrementCompactionCount: () => {
      compactionCount += 1;
    },
    getCompactionCount: () => compactionCount,
    noteCompactionTokensAfter: vi.fn(),
    ensureCompactionPromise: vi.fn(),
  });
  return ctx;
}

function assistant(timestamp?: number): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    stopReason: "stop",
    usage: { ...createZeroUsageFixture(), input: 123_000, totalTokens: 123_000 },
    ...(timestamp !== undefined ? { timestamp } : {}),
  } as AgentMessage;
}
function summary(): AgentMessage {
  return {
    role: "compactionSummary",
    summary: "compressed",
    tokensBefore: 120_000,
  } as AgentMessage;
}
const completed = {
  status: "completed",
  tokensBefore: 100,
  tokensAfter: 50,
  willRetry: false,
} as const;
const endEvent = (
  outcome: Parameters<typeof handleCompactionEnd>[1]["outcome"] = completed,
  reason: Parameters<typeof handleCompactionEnd>[1]["reason"] = "threshold",
) => ({ type: "compaction_end" as const, reason, outcome });
const usage = (messages: AgentMessage[]) =>
  messages.filter((message) => message.role === "assistant").map((message) => message.usage);

describe("compaction handlers", () => {
  it("preserves history-guard attribution and missing-history notices", async () => {
    const ctx = createCompactionContext([]);
    const onAgentEvent = (ctx.params.onAgentEvent = vi.fn());
    handleCompactionStart(ctx, {
      type: "compaction_start",
      reason: "history_guard",
      hooksHandled: true,
    });
    expect(ctx.log.info).toHaveBeenCalledWith(
      "embedded run auto-compaction start",
      expect.objectContaining({ reason: "history_guard" }),
    );
    await handleCompactionEnd(
      ctx,
      endEvent({ ...completed, qualityDegraded: true, historyDropped: true }, "history_guard"),
    );
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "compaction",
      data: {
        phase: "end",
        completed: true,
        willRetry: false,
        outcome: "completed",
        qualityDegraded: true,
        historyDropped: true,
      },
    });
  });

  const privateMarker = "private_compaction_payload";
  const reason = `Provider unavailable: ${privateMarker.repeat(100)}`;
  it.each([
    ["default subscription floor", {}, 2, 2],
    ["caller-owned accounting", { compactionCountOwner: "caller" }, 1, 2],
    ["detached subscription", { sessionPersistence: "detached" }, 1, 0],
  ] as const)(
    "preserves local compaction facts under %s",
    async (_name, options, expectedCount, expectedEventCount) => {
      const storePath = path.join(sessionDirs.make(), "sessions.json");
      const agentId = "test-agent";
      const runId = `run-compaction-owner-${randomUUID()}`;
      const sessionKey = `agent:${agentId}:${runId}`;
      await seedSessionStore({ storePath, sessionKey, compactionCount: 1 });
      const before = structuredClone(
        loadSessionEntry({ storePath, sessionKey, readConsistency: "latest" }),
      );
      const onAgentEvent = vi.fn();
      const { emit, subscription } = createSubscribedSessionHarness({
        ...options,
        runId,
        sessionId: "session-1",
        sessionKey,
        agentId,
        config: { session: { store: storePath } },
        sessionExtras: { messages: [] },
        onAgentEvent,
      });
      const sql =
        "compactionCountOwner" in options && options.compactionCountOwner === "caller"
          ? observeMainThreadSql()
          : undefined;
      try {
        sql?.calibrate();
        emit(endEvent());
        emit(endEvent());
        await subscription.waitForPendingEvents();
        if (sql) {
          expect(sql.count()).toBe(0);
          sql.restore();
        }
        await vi.dynamicImportSettled();
        await reconcileSessionStoreCompactionCountAfterSuccess({
          sessionKey,
          agentId,
          configStore: storePath,
          observedCompactionCount: 1,
        });
        expect(subscription.getCompactionCount()).toBe(2);
        expect(subscription.getLastCompactionTokensAfter()).toBe(50);
        expect(onAgentEvent).toHaveBeenCalledTimes(2);
        expect(onAgentEvent).toHaveBeenCalledWith({
          stream: "compaction",
          data: { phase: "end", completed: true, willRetry: false, outcome: "completed" },
        });
        const events = (await listSessionStateEventsSince(sessionKey, agentId, 0)).events.filter(
          (event) => event.runId === runId,
        );
        expect(events).toHaveLength(expectedEventCount);
        expect(events.every((event) => event.kind === "compacted")).toBe(true);
        const after = loadSessionEntry({ storePath, sessionKey, readConsistency: "latest" });
        expect(after?.compactionCount).toBe(expectedCount);
        if (expectedCount === 1) {
          expect(after).toEqual(before);
        }
      } finally {
        sql?.restore();
        subscription.unsubscribe();
      }
    },
  );

  it.each([
    ["failed usage is preserved", [assistant(1_000)], [false], { status: "failed", reason }],
    ["aborted usage is preserved", [assistant(1_000)], [false], { status: "aborted" }],
    ["legacy ordering", [assistant(), summary(), assistant()], [true, false], completed],
  ] satisfies Array<[string, AgentMessage[], boolean[], Parameters<typeof endEvent>[0]]>)(
    "%s",
    async (_name, messages, stale, outcome) => {
      const before = usage(messages);
      const ctx = createCompactionContext(messages);
      const onAgentEvent = (ctx.params.onAgentEvent = vi.fn());
      await handleCompactionEnd(
        ctx,
        endEvent(outcome, outcome?.status === "failed" ? "overflow" : "threshold"),
      );
      if (outcome?.status === "failed") {
        expect(ctx.log.warn).toHaveBeenCalledOnce();
        expect(JSON.stringify(vi.mocked(ctx.log.warn).mock.calls)).not.toContain(privateMarker);
        expect(onAgentEvent).toHaveBeenCalledWith({
          stream: "compaction",
          data: { phase: "end", completed: false, willRetry: false, outcome: "failed", reason },
        });
      }
      expect(usage(messages)).toEqual(
        stale.map((isStale, index) => (isStale ? makeZeroUsageSnapshot() : before[index])),
      );
    },
  );
});

it("tells compaction hooks when the session is private", async () => {
  const before = vi.fn();
  const after = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_compaction", handler: before },
      { hookName: "after_compaction", handler: after },
    ]),
  );
  try {
    const ctx = createCompactionContext([assistant()]);
    Object.assign(ctx.params, { privateSession: true });
    handleCompactionStart(ctx, { type: "compaction_start", reason: "threshold" });
    void handleCompactionEnd(ctx, endEvent());
    await vi.waitFor(() => expect(after).toHaveBeenCalledOnce());
    for (const hook of [before, after]) {
      expect(hook.mock.calls[0]?.[1]).toMatchObject({ privateSession: true });
    }
  } finally {
    resetGlobalHookRunner();
  }
});
