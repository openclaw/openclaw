import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveEmbeddedSessionContextLimits } from "../../agents/embedded-agent-runner/run/session-context-limits.js";
import { createContextEngine } from "../../agents/harness/context-engine-lifecycle.test-support.js";
import { selectSwitchView, withContextHandoff } from "../../agents/harness/context-handoff.js";
import {
  sessionManagerProjectedEntryIds,
  sessionManagerReadInitialContext,
  sessionManagerReadWarmHandoff,
} from "../../agents/sessions/session-manager-current-turn.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { enableNodeSqliteKyselyStatementCache } from "../../infra/kysely-sync-cache-state.js";
import * as admission from "../../infra/sqlite-database-admission.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  upsertSessionEntryCore,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import {
  readSessionTranscriptContextMessages,
  readSessionTranscriptModelContext,
} from "./session-accessor.sqlite-model-context.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { touchTranscriptMutationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";

async function seedScope(state: { statePath(name: string): string }, sessionId: string) {
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: state.statePath("transcript.sqlite"),
  };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  return scope;
}

it("recovers the same complete switch goal on fresh and reused bounded navigation reads", () =>
  withOpenClawTestState({ label: "handoff-navigation" }, async (state) => {
    const scope = await seedScope(state, "handoff");
    const manager = await SessionManager.openAsync(scope);
    const goal = await manager.appendMessageAsync({
      role: "user",
      content: "original",
      timestamp: 1,
    });
    assert(goal);
    const media = await manager.appendMessageAsync(
      Object.assign(
        { role: "user" as const, content: "attachment", timestamp: 2 },
        { __openclaw: { lateMedia: true } },
      ),
    );
    assert(media);
    for (let index = 0; index < 12; index++) {
      await manager.appendMessageAsync({
        role: "user",
        content: `earlier ${index}`,
        timestamp: 3 + index * 2,
      });
      await manager.appendMessageAsync(
        makeAgentAssistantMessage({
          provider: "other",
          timestamp: 4 + index * 2,
          content: [{ type: "text", text: "a".repeat(1600) }],
        }),
      );
    }
    const view = (
      session: SessionManager,
      maxBytes = 4000,
      onWarmHandoff?: (replyId: string, ids: readonly string[]) => void,
    ) => {
      const messages = session.buildSessionContext().messages;
      const ids = new Map(
        session
          .getBranch()
          .flatMap((entry) =>
            entry.type === "message" ? [[entry.message.timestamp, entry.id] as const] : [],
          ),
      );
      return selectSwitchView({
        messages,
        route: "openai/test-model",
        pendingStart: messages.length,
        now: 35,
        onWarmHandoff,
        cacheLifetimeMs: () => 300000,
        maxBytes,
        pointer: () => ({ sessionKey: scope.sessionKey, historyTool: true }),
        entryId: (message) => ids.get(Reflect.get(message, "timestamp")),
      });
    };
    const original = view(manager);
    assert(original?.record);
    await manager.appendMessageAsync({ role: "user", content: "continue", timestamp: 30 });
    const switchReply = await manager.appendMessageAsync(
      withContextHandoff(
        makeAgentAssistantMessage({ content: [{ type: "text", text: "ok" }], timestamp: 31 }),
        original.record,
      ),
    );
    const tight = await SessionManager.openModelContextAsync(scope, {
      limits: { maxEvents: 4, maxBytes: 65536, handoffRoute: "openai/test-model" },
    });
    expect(tight.buildSessionContext().messages).toContainEqual(
      expect.objectContaining({ role: "assistant", provider: "other", timestamp: 26 }),
    );
    expect(JSON.stringify(view(tight, 1200)?.messages[0])).toContain("[OpenClaw context handoff]");
    for (const maxEvents of [20, 27]) {
      const limits = { maxEvents, maxBytes: 65536, handoffRoute: "openai/test-model" };
      const first = readSessionTranscriptModelContext(scope, undefined, limits);
      expect(first.events.slice(1, 3)).toMatchObject([{ id: goal }, { id: media }]);
      expect(first.events.length).toBeLessThanOrEqual(limits.maxEvents + 1);
      const warm = readSessionTranscriptModelContext(scope, undefined, {
        ...limits,
        handoffRoute: "other/test-model",
      });
      expect(warm.events).toEqual(
        readSessionTranscriptModelContext(scope, undefined, {
          maxEvents,
          maxBytes: limits.maxBytes,
        }).events,
      );
      expect(readSessionTranscriptModelContext(scope, undefined, limits)).toEqual(first);
      const resident = await SessionManager.openBoundedAsync(scope, limits);
      const projected = await resident[sessionManagerReadInitialContext]();
      expect(resident.getBranch().some((entry) => entry.id === goal)).toBe(false);
      expect(
        projected.messages
          .slice(0, 2)
          .map((message) => resident[sessionManagerProjectedEntryIds]?.get(message)),
      ).toEqual([goal, media]);
      const opened = await SessionManager.openModelContextAsync(scope, { limits });
      expect(view(opened)?.messages.slice(0, original.messages.length)).toEqual(original.messages);
    }
    const target = { provider: "openai", modelId: "test-model" };
    const custom = createContextEngine();
    const ordinary = { maxEvents: 20, maxBytes: 65536 };
    const unscoped = readSessionTranscriptModelContext(scope, undefined, ordinary);
    const copied = await seedScope(state, "copied-handoff");
    const [, ...inherited] = loadTranscriptEventsSync(scope);
    await replaceTranscriptEvents(copied, [
      {
        type: "session",
        version: 4,
        id: copied.sessionId,
        parentSession: scope.sessionId,
        inheritedThrough: [switchReply],
      },
      ...inherited,
    ]);
    const copiedLimits = { ...resolveEmbeddedSessionContextLimits(target), ...ordinary };
    const child = readSessionTranscriptModelContext(copied, undefined, copiedLimits);
    expect(child.events).toEqual(
      readSessionTranscriptModelContext(copied, undefined, ordinary).events,
    );
    expect(child.events).toContainEqual(expect.objectContaining({ id: switchReply }));
    expect(child.events).not.toContainEqual(expect.objectContaining({ id: goal }));
    const customLimits = {
      ...resolveEmbeddedSessionContextLimits({ ...target, contextEngine: custom }),
      ...ordinary,
    };
    expect(readSessionTranscriptModelContext(scope, undefined, customLimits).events).toEqual(
      unscoped.events,
    );
    await manager.appendMessageAsync({ role: "user", content: "intervening", timestamp: 33 });
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({
        provider: "other",
        content: [{ type: "text", text: "intervening answer" }],
        timestamp: 34,
      }),
    );
    const warmLimits = { ...resolveEmbeddedSessionContextLimits(target), ...ordinary };
    const warmSession = await SessionManager.openBoundedAsync(scope, warmLimits);
    const opening = vi.fn();
    view(warmSession, 4000, opening);
    expect(opening).toHaveBeenCalledWith(switchReply, [goal, media]);
    assert(switchReply);
    const recovered = await warmSession[sessionManagerReadWarmHandoff](
      "openai/test-model",
      switchReply,
    );
    assert(recovered);
    expect(
      recovered.messages.slice(0, 2).map((message) => recovered.entryIds.get(message)),
    ).toEqual([goal, media]);
    expect(recovered.messages.at(-1)).toMatchObject({ role: "assistant", timestamp: 34 });
  }));

it("streams long full-fidelity contexts and closes early readers", () =>
  withOpenClawTestState({ label: "context-payload-cursors" }, async (state) => {
    const scope = await seedScope(state, "cursors");
    const messages = Array.from({ length: 820 }, (_, index) => ({
      role: "user" as const,
      content: `Question ${index}`,
      timestamp: index,
    }));
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...messages.map((message, index) => ({
        type: "message",
        id: `entry-${index}`,
        parentId: index ? `entry-${index - 1}` : null,
        message,
      })),
    ]);
    expect(readSessionTranscriptContextMessages(scope, (context) => [...context])).toEqual(
      messages,
    );
    await appendTranscriptEvent(scope, {
      type: "custom",
      id: "bad-placement",
      parentId: "entry-819",
      customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
      data: { afterEntryId: "entry-819", resultEntryIds: ["missing-result"] },
    });
    let retained: Iterator<unknown> | undefined;
    readSessionTranscriptContextMessages(scope, (context) => {
      retained = context[Symbol.iterator]();
      expect(retained.next().value).toEqual(messages[0]);
    });
    expect(retained?.next().done).toBe(true);
    expect(() => readSessionTranscriptContextMessages(scope, (context) => [...context])).toThrow(
      "Background result placement payload is unavailable",
    );
  }));

it("retains accepted background artifacts across bounded placement and compaction without rewriting legacy history", () =>
  withOpenClawTestState({ label: "background-result-placement" }, async (state) => {
    const scope = await seedScope(state, "placement");
    const manager = await SessionManager.openAsync(scope);
    const legacy = makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text: "Legacy result" }],
    });
    await manager.appendMessageAsync(legacy);
    const pending = {
      ...legacy,
      content: [{ type: "text" as const, text: "Deferred result" }],
      excludeFromContext: true,
      openclawModelPlacement: "pending",
    };
    const resultId = await manager.appendMessageAsync(pending);
    assert(resultId);
    const signed = makeAgentAssistantMessage({
      content: [{ type: "text", text: "Provider output" }],
    });
    const afterEntryId = await manager.appendMessageAsync(signed);
    assert(afterEntryId);
    for (const round of [0, 1]) {
      for (const limits of [undefined, { maxBytes: 16384, maxEvents: 1 }]) {
        const recovered = await SessionManager.openModelContextAsync(scope, { limits });
        const artifact = recovered.getEntry(resultId);
        assert(artifact?.type === "message");
        expect(artifact.message).toEqual(pending);
        expect(recovered.buildSessionContext().messages).toEqual(
          limits ? [signed] : [legacy, signed],
        );
      }
      if (round === 0) {
        await manager.appendCustomEntryAsync("recovery-checkpoint", {});
      }
    }
    const before = JSON.stringify(loadTranscriptEventsSync(scope));
    const bounded = await SessionManager.openBoundedAsync(scope, { maxBytes: 16384, maxEvents: 2 });
    expect(bounded.getBranch().some((entry) => entry.id === resultId)).toBe(true);
    expect(bounded.buildSessionContext().messages).toEqual([signed]);
    expect((await SessionManager.openAsync(scope)).buildSessionContext().messages).toEqual([
      legacy,
      signed,
    ]);
    expect(JSON.stringify(loadTranscriptEventsSync(scope))).toBe(before);
    const marker = await manager.appendCustomEntryAsync(BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE, {
      afterEntryId,
      resultEntryIds: [resultId],
    });
    const next = { role: "user" as const, content: "Continue", timestamp: 1 };
    await manager.appendMessageAsync(next);
    const placed = { ...legacy, content: pending.content };
    for (const read of [
      () => SessionManager.openAsync(scope),
      () => SessionManager.openModelContextAsync(scope),
      () =>
        SessionManager.openModelContextAsync(scope, {
          limits: { maxBytes: 16384, maxEvents: 100 },
        }),
    ]) {
      expect((await read()).buildSessionContext().messages).toEqual([legacy, signed, placed, next]);
    }
    expect(readSessionTranscriptContextMessages(scope, (messages) => [...messages])).toEqual([
      legacy,
      signed,
      placed,
      next,
    ]);
    const tail = { maxBytes: 16384, maxEvents: 2 };
    for (const read of [
      () => SessionManager.openBoundedAsync(scope, tail),
      () => SessionManager.openModelContextAsync(scope, { limits: tail }),
      () => SessionManager.openModelContextAsync(scope, { limits: tail }),
    ]) {
      expect((await read()).buildSessionContext().messages).toEqual([placed, next]);
    }
    await manager.appendCompactionAsync("Earlier conversation", marker, 100);
    const compacted = (await SessionManager.openModelContextAsync(scope)).buildSessionContext()
      .messages;
    expect(compacted.slice(1)).toEqual([placed, next]);
    expect(readSessionTranscriptContextMessages(scope, (messages) => [...messages])).toEqual(
      compacted,
    );
    expect(
      JSON.stringify(loadTranscriptEventsSync(scope).slice(0, JSON.parse(before).length)),
    ).toBe(before);
  }));

it.each(["missing", "unknown"] as const)(
  "honors resets with %s identity facts when bounding background results",
  (identity) =>
    withOpenClawTestState({ label: `background-reset-${identity}` }, async (state) => {
      const scope = await seedScope(state, "placement");
      await SessionManager.openAsync(scope);
      await appendTranscriptMessage(scope, {
        eventId: "pending",
        message: {
          ...makeAgentAssistantMessage({
            provider: "openclaw",
            model: "automation-result",
            content: [{ type: "text", text: "Result before reset" }],
          }),
          excludeFromContext: true,
          openclawModelPlacement: "pending",
        },
      });
      await appendTranscriptEvent(scope, {
        type: "reset",
        id: identity === "unknown" ? "reset" : undefined,
        reason: "new",
      });
      await appendTranscriptMessage(scope, {
        eventId: "tail",
        message: { role: "user", content: "Later request", timestamp: 1 },
      });
      await waitForSessionTranscriptProjection(scope);
      if (identity === "unknown") {
        runOpenClawAgentWriteTransaction(
          ({ db }) => {
            const changed = db
              .prepare(
                "UPDATE transcript_event_identities SET event_type=NULL WHERE session_id=? AND event_id=?",
              )
              .run(scope.sessionId, "reset");
            expect(changed.changes).toBe(1);
          },
          toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
        );
      }
      const context = readSessionTranscriptBoundedActiveContextCore(scope, {
        maxBytes: 16_384,
        maxEvents: 1,
      });
      expect(context.events).toMatchObject([{ type: "session" }, { id: "tail" }]);
      expect(context.totalEvents).toBe(3);
    }),
);

it("keeps stored and subsequent model contexts detached from caller mutations", () =>
  withOpenClawTestState({ label: "model-context-payload-ownership" }, async (state) => {
    const scope = await seedScope(state, "payload-ownership");
    const manager = await SessionManager.openAsync(scope);
    const retainedId = await manager.appendMessageAsync({
      role: "user",
      content: "retained question",
      timestamp: 1,
    });
    assert(retainedId);
    const compactionId = await manager.appendCompactionAsync("earlier context", retainedId, 100);
    const latestId = await manager.appendMessageAsync({
      role: "user",
      content: "latest question",
      timestamp: 2,
    });
    const stored = JSON.stringify(loadTranscriptEventsSync(scope));
    const context = readSessionTranscriptModelContext(scope, undefined, {
      maxBytes: 8192,
      maxEvents: 2,
    });
    expect(context.events.slice(1)).toMatchObject([
      {
        type: "compaction",
        id: compactionId,
        parentId: null,
        firstKeptEntryId: compactionId,
        summary: "earlier context",
      },
      {
        type: "message",
        id: latestId,
        parentId: compactionId,
        message: { role: "user", content: "latest question", timestamp: 2 },
      },
    ]);
    const serialized = JSON.stringify(context);
    const message = context.events.at(-1);
    assert(message && typeof message === "object" && "message" in message);
    assert(message.message && typeof message.message === "object");
    Object.assign(message.message, { content: "caller mutation" });
    expect(
      JSON.stringify(
        readSessionTranscriptModelContext(scope, undefined, { maxBytes: 8192, maxEvents: 2 }),
      ),
    ).toBe(serialized);
    expect(JSON.stringify(loadTranscriptEventsSync(scope))).toBe(stored);
  }));

it("reuses only unchanged model context without page receipts", () =>
  withOpenClawTestState({ label: "context-without-receipts" }, async (state) => {
    const scope = await seedScope(state, "receipts");
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "hello", timestamp: 1 },
    });
    using _ = vi.spyOn(admission, "readSqliteDatabaseScopedWriteToken").mockReturnValue(undefined);
    const read = () =>
      readSessionTranscriptModelContext(scope, undefined, { maxBytes: 4096, maxEvents: 1 });
    const first = read();
    expect(first.events.length).toBeGreaterThan(0);
    const sql = observeHostDataSql();
    try {
      expect(read()).toEqual(first);
      expect(sql.queries.some((query) => query.includes("model_bytes"))).toBe(false);
      runOpenClawAgentWriteTransaction(
        (database) => touchTranscriptMutationInTransaction(database, scope.sessionId),
        toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      );
      expect(read().version?.updatedAt).not.toBe(first.version?.updatedAt);
      expect(sql.queries.some((query) => query.includes("model_bytes"))).toBe(true);
    } finally {
      sql.restore();
    }
  }));

it("retains model context navigation snapshots across interleaved sessions on one connection", () =>
  withOpenClawTestState({ label: "interleaved-navigation-lru" }, async (state) => {
    const scopeA = await seedScope(state, "interleaved-a");
    const scopeB = await seedScope(state, "interleaved-b");
    await appendTranscriptMessage(scopeA, {
      message: { role: "user", content: "hello A", timestamp: 1 },
    });
    await appendTranscriptMessage(scopeB, {
      message: { role: "user", content: "hello B", timestamp: 2 },
    });
    const limits = { maxBytes: 4096, maxEvents: 2 };
    const firstA = readSessionTranscriptModelContext(scopeA, undefined, limits);
    const firstB = readSessionTranscriptModelContext(scopeB, undefined, limits);
    expect(firstA.events.length).toBeGreaterThan(1);
    expect(firstB.events.length).toBeGreaterThan(1);

    const sql = observeHostDataSql();
    try {
      expect(readSessionTranscriptModelContext(scopeA, undefined, limits)).toEqual(firstA);
      expect(readSessionTranscriptModelContext(scopeB, undefined, limits)).toEqual(firstB);
      expect(sql.queries.some((query) => query.includes("model_bytes"))).toBe(false);
    } finally {
      sql.restore();
    }
  }));

it("reuses fixed prepared SQL across varying model-context batch sizes and tool-result omissions", () =>
  withOpenClawTestState({ label: "fixed-model-context-sql" }, async (state) => {
    const seedTurns = async (sessionId: string, turns: number) => {
      const scope = await seedScope(state, sessionId);
      const events: Record<string, unknown>[] = [{ type: "session", id: sessionId, version: 3 }];
      let parentId: string | null = null;
      for (let i = 0; i < turns; i++) {
        const userId = `u-${i}`;
        const assistantId = `a-${i}`;
        const toolId = `t-${i}`;
        events.push(
          {
            type: "message",
            id: userId,
            parentId,
            message: { role: "user", content: `prompt ${i}`, timestamp: i * 3 + 1 },
          },
          {
            type: "message",
            id: assistantId,
            parentId: userId,
            message: {
              ...makeAgentAssistantMessage({
                content: [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: {} }],
                timestamp: i * 3 + 2,
              }),
              providerReplay: {
                type: "openai-responses-compaction",
                encryptedContent: `checkpoint-${i}`,
              },
            },
          },
          {
            type: "message",
            id: toolId,
            parentId: assistantId,
            message: {
              role: "toolResult",
              toolCallId: `call-${i}`,
              toolName: "read",
              content: [
                { type: "text", text: `marker-${i}-` + "x".repeat(i === turns - 1 ? 64 : 1800) },
              ],
              isError: false,
              timestamp: i * 3 + 3,
            },
          },
        );
        parentId = toolId;
      }
      await replaceTranscriptEvents(scope, events);
      return scope;
    };

    const small = await seedTurns("fixed-sql-small", 3);
    const medium = await seedTurns("fixed-sql-medium", 4);
    const large = await seedTurns("fixed-sql-large", 6);
    const db = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteTranscriptScope(small))).db;
    enableNodeSqliteKyselyStatementCache(requireNativeSqliteDatabase(db));

    const extractToolTexts = (events: unknown[]) =>
      events.flatMap((event) => {
        if (!event || typeof event !== "object" || !("message" in event)) {
          return [];
        }
        const message = (
          event as {
            message?: { role?: string; toolCallId?: string; content?: Array<{ text?: string }> };
          }
        ).message;
        if (message?.role !== "toolResult") {
          return [];
        }
        return [[message.toolCallId, message.content?.[0]?.text ?? ""] as const];
      });
    const hasProviderReplay = (events: unknown[]) =>
      events.some(
        (event) =>
          event &&
          typeof event === "object" &&
          "message" in event &&
          Boolean((event as { message?: { providerReplay?: unknown } }).message?.providerReplay),
      );

    const sql = observeHostDataSql();
    const [prepareMock] = sql.calls;
    assert(prepareMock);
    const countPreparedBatchSql = () =>
      prepareMock.mock.calls.filter(
        ([sqlText]) =>
          typeof sqlText === "string" &&
          sqlText.includes('from "transcript_events"') &&
          sqlText.includes('"seq" in (SELECT value FROM json_each(?))'),
      ).length;
    try {
      // Two reads warm the two-hit prepared-statement cache across distinct batch shapes.
      const smallContext = readSessionTranscriptModelContext(small, undefined, {
        maxBytes: 4200,
        maxEvents: 30,
        toolResultOverflow: "omit",
      });
      const mediumContext = readSessionTranscriptModelContext(medium, undefined, {
        maxBytes: 5200,
        maxEvents: 30,
        toolResultOverflow: "omit",
      });
      const warmedPreparedCount = countPreparedBatchSql();
      const smallTools = extractToolTexts(smallContext.events);
      const mediumTools = extractToolTexts(mediumContext.events);
      expect(warmedPreparedCount).toBeGreaterThan(0);
      expect(hasProviderReplay(smallContext.events)).toBe(false);
      expect(hasProviderReplay(mediumContext.events)).toBe(false);
      expect(smallTools.some(([, text]) => text.includes("omitted"))).toBe(true);
      expect(mediumTools.some(([, text]) => text.includes("omitted"))).toBe(true);
      expect(smallTools.at(-1)?.[1]).toContain("marker-2-");
      expect(mediumTools.at(-1)?.[1]).toContain("marker-3-");

      const largeContext = readSessionTranscriptModelContext(large, undefined, {
        maxBytes: 6800,
        maxEvents: 30,
        toolResultOverflow: "omit",
      });
      const largeTools = extractToolTexts(largeContext.events);
      expect(hasProviderReplay(largeContext.events)).toBe(false);
      expect(largeTools.filter(([, text]) => text.includes("omitted")).length).toBeGreaterThan(
        smallTools.filter(([, text]) => text.includes("omitted")).length,
      );
      expect(largeTools.at(-1)?.[1]).toContain("marker-5-");

      // Third session with a different batch size and more omissions reuses the cached statements.
      expect(countPreparedBatchSql()).toBe(warmedPreparedCount);
      expect(sql.queries.some((query) => query.includes("CASE seq WHEN"))).toBe(false);
      expect(sql.queries.some((query) => query.includes("json_extract("))).toBe(true);
    } finally {
      sql.restore();
    }
  }));
