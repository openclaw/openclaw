import assert from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { enableNodeSqliteKyselyStatementCache } from "../../infra/kysely-sync-cache-state.js";
import * as admissionWait from "../../infra/sqlite-database-admission-wait.js";
import * as admission from "../../infra/sqlite-database-admission.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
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
  validateSessionTranscriptContextVersion,
} from "./session-accessor.sqlite-model-context.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import {
  readTranscriptGenerationInTransaction,
  touchTranscriptMutationInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { rewriteTranscriptEventRowsExact } from "./session-accessor.sqlite-transcript-write.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import * as navigationPages from "./session-model-context-pages.js";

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

it("validates linear active suffix appends without scanning the full transcript history", () =>
  withOpenClawTestState({ label: "fast-prefix-context-validation" }, async (state) => {
    const scope = await seedScope(state, "fast-prefix-session");
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      {
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: "first", timestamp: 1 },
      },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        message: makeAgentAssistantMessage({
          content: [{ type: "text", text: "second" }],
          timestamp: 2,
        }),
      },
    ]);
    await waitForSessionTranscriptProjection(scope);

    const beforeAppend = readSessionTranscriptModelContext(scope).version;
    await appendTranscriptMessage(scope, {
      eventId: "m3",
      parentId: "m2",
      message: { role: "user", content: "third", timestamp: 3 },
    });
    await waitForSessionTranscriptProjection(scope);

    const isUnboundedTranscriptScan = (query: string) =>
      query.includes('from "transcript_events"') &&
      query.includes('order by "seq" asc') &&
      !query.includes('"seq" > ?');

    const linearSql = observeHostDataSql();
    try {
      expect(() => validateSessionTranscriptContextVersion(scope, beforeAppend)).not.toThrow();
      expect(linearSql.queries.some(isUnboundedTranscriptScan)).toBe(false);
    } finally {
      linearSql.restore();
    }

    const beforeCompaction = readSessionTranscriptModelContext(scope).version;
    await appendTranscriptEvent(scope, {
      type: "compaction",
      id: "c1",
      parentId: "m3",
      firstKeptEntryId: "m3",
      summary: "summary",
      tokensBefore: 100,
    });
    await waitForSessionTranscriptProjection(scope);

    const compactionSql = observeHostDataSql();
    try {
      expect(() => validateSessionTranscriptContextVersion(scope, beforeCompaction)).toThrow(
        /Session transcript changed/u,
      );
      expect(compactionSql.queries.some(isUnboundedTranscriptScan)).toBe(false);
    } finally {
      compactionSql.restore();
    }

    const beforeBranch = readSessionTranscriptModelContext(scope).version;
    await appendTranscriptMessage(scope, {
      eventId: "m4-branch",
      parentId: "m1",
      message: { role: "user", content: "branched", timestamp: 4 },
    });
    await waitForSessionTranscriptProjection(scope);

    expect(() => validateSessionTranscriptContextVersion(scope, beforeBranch)).toThrow(
      /Session transcript changed/u,
    );
  }));

const userMessage = (id: string, parentId: string | null, content: string, timestamp: number) => ({
  type: "message",
  id,
  parentId,
  message: { role: "user", content, timestamp },
});

function observeNavigationScans() {
  const observed = { scanned: 0 };
  const original = navigationPages.readModelContextNavigationPages;
  const spy = vi
    .spyOn(navigationPages, "readModelContextNavigationPages")
    .mockImplementation((params) =>
      original({
        ...params,
        *readRows(after, through) {
          for (const row of params.readRows(after, through)) {
            observed.scanned += 1;
            yield row;
          }
        },
      }),
    );
  return { observed, restore: () => spy.mockRestore() };
}

it("keeps navigation warm after prompt recording but reads real edits and replacements", () =>
  withOpenClawTestState({ label: "annotation-navigation" }, async (state) => {
    const scope = await seedScope(state, "annotation-navigation");
    const header = { type: "session", id: scope.sessionId, version: 3 };
    const events = Array.from({ length: 1100 }, (_, index) =>
      userMessage(`q-${index}`, index ? `q-${index - 1}` : null, `Question ${index}`, index),
    );
    await replaceTranscriptEvents(scope, [header, ...events]);
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
    );
    const generation = () => readTranscriptGenerationInTransaction(database, scope.sessionId)!;
    const { observed, restore } = observeNavigationScans();
    const read = () => {
      observed.scanned = 0;
      return readSessionTranscriptModelContext(scope, undefined, { maxEvents: 2, maxBytes: 8192 });
    };
    const rewriteLast = async (before: object, event: object) =>
      expect(
        await rewriteTranscriptEventRowsExact(scope, {
          expectedGeneration: generation(),
          rows: [{ seq: 1100, expectedEventJson: JSON.stringify(before), event }],
        }),
      ).toBeTruthy();
    try {
      const before = read();
      expect(observed.scanned).toBeGreaterThanOrEqual(1101);
      expect(read().events).toEqual(before.events);
      expect(observed.scanned).toBe(0);
      const last = events.at(-1)!;
      const annotated = {
        ...last,
        message: {
          ...last.message,
          __openclaw: { mirrorIdentity: "native-turn:prompt", upstreamUserText: "native prompt" },
        },
      };
      const priorGeneration = generation();
      await rewriteLast(last, annotated);
      expect(generation()).not.toBe(priorGeneration);
      expect(read().events.at(-1)).toMatchObject({ message: { content: "Question 1099" } });
      expect(observed.scanned).toBeLessThanOrEqual(512);
      expect(loadTranscriptEventsSync(scope).at(-1)).toEqual(annotated);
      const lookup = admission.getSqliteDatabaseAdmission;
      const failLookup = (error: Error) => {
        let pending = true;
        return vi.spyOn(admission, "getSqliteDatabaseAdmission").mockImplementation((...args) => {
          if (pending && args[1].name === "transcript.metadata-only-generations") {
            pending = false;
            throw error;
          }
          return lookup(...args);
        });
      };
      {
        using _ = failLookup(new SqliteWorkerError("relay closed", "unavailable"));
        expect(read().events.at(-1)).toMatchObject({ message: { content: "Question 1099" } });
      }
      {
        using _ = failLookup(new SqliteWorkerError("relay closed", "unavailable"));
        using cancelled = vi
          .spyOn(admissionWait, "assertSqliteDatabaseAdmissionWaitActive")
          .mockImplementation(() => {
            throw new SqliteWorkerError("exchange cancelled by its caller", "unavailable");
          });
        expect(read).toThrow("exchange cancelled by its caller");
        expect(cancelled).toHaveBeenCalledOnce();
      }
      {
        using _ = failLookup(new Error("disk failed"));
        expect(read).toThrow("disk failed");
      }
      const edited = {
        ...annotated,
        message: { ...annotated.message, content: "Edited question" },
      };
      await rewriteLast(annotated, edited);
      expect(read().events.at(-1)).toMatchObject({ message: { content: "Edited question" } });
      await replaceTranscriptEvents(scope, [header, userMessage("replacement", null, "New", 1101)]);
      expect(read().events.slice(1)).toMatchObject([{ id: "replacement" }]);
    } finally {
      restore();
    }
  }));

it("keeps navigation only across an unbroken chain of retained prompt notes", () =>
  withOpenClawTestState({ label: "annotation-chain" }, async (state) => {
    const scope = await seedScope(state, "annotation-chain");
    const header = { type: "session", id: scope.sessionId, version: 3 };
    const events = Array.from({ length: 1100 }, (_, index) =>
      userMessage(`q-${index}`, index ? `q-${index - 1}` : null, `Question ${index}`, index),
    );
    await replaceTranscriptEvents(scope, [header, ...events]);
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
    );
    const { observed, restore } = observeNavigationScans();
    const read = () => {
      observed.scanned = 0;
      return readSessionTranscriptModelContext(scope, undefined, { maxEvents: 2, maxBytes: 8192 });
    };
    type Row = (typeof events)[number];
    type NotedRow = Row & { message: Row["message"] & { __openclaw?: { mirrorIdentity: string } } };
    let last: NotedRow = events.at(-1)!;
    const rewriteLast = async (change: (event: NotedRow) => NotedRow) => {
      const event = change(last);
      expect(
        await rewriteTranscriptEventRowsExact(scope, {
          expectedGeneration: readTranscriptGenerationInTransaction(database, scope.sessionId)!,
          rows: [{ seq: 1100, expectedEventJson: JSON.stringify(last), event }],
        }),
      ).toBeTruthy();
      last = event;
    };
    const note = (mirrorIdentity: string) =>
      rewriteLast((event) => ({
        ...event,
        message: { ...event.message, __openclaw: { mirrorIdentity } },
      }));
    try {
      read();
      read();
      expect(observed.scanned).toBe(0);
      await note("native-turn:first");
      await note("native-turn:second");
      expect(read().events.at(-1)).toMatchObject({ message: { content: "Question 1099" } });
      expect(observed.scanned).toBeLessThanOrEqual(512);
      await note("native-turn:third");
      await rewriteLast((event) => ({
        ...event,
        message: { ...event.message, content: "Edited" },
      }));
      await note("native-turn:fourth");
      expect(read().events.at(-1)).toMatchObject({ message: { content: "Edited" } });
      expect(observed.scanned).toBeGreaterThanOrEqual(1101);
      await note("native-turn:fifth");
      for (let index = 0; index < 128; index += 1) {
        runOpenClawAgentWriteTransaction(
          (writer) =>
            navigationPages.publishMetadataOnlyGenerationChange(writer.db, "other-chat", {
              previous: `previous-${index}`,
              next: `next-${index}`,
            }),
          toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
        );
      }
      expect(read().events.at(-1)).toMatchObject({ message: { content: "Edited" } });
      expect(observed.scanned).toBeGreaterThanOrEqual(1101);
    } finally {
      restore();
    }
  }));

it("rebuilds navigation when a prompt note rewrite rolls back", () =>
  withOpenClawTestState({ label: "annotation-rollback" }, async (state) => {
    const scope = await seedScope(state, "annotation-rollback");
    const prompt = userMessage("prompt", null, "Prompt", 1);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      prompt,
    ]);
    const options = toDatabaseOptions(resolveSqliteTranscriptScope(scope));
    const database = openOpenClawAgentDatabase(options);
    const { observed, restore } = observeNavigationScans();
    const read = () => {
      observed.scanned = 0;
      return readSessionTranscriptModelContext(scope, undefined, { maxEvents: 10, maxBytes: 8192 });
    };
    try {
      read();
      read();
      expect(observed.scanned).toBe(0);
      const before = readTranscriptGenerationInTransaction(database, scope.sessionId);
      expect(() =>
        runOpenClawAgentWriteTransaction((writer) => {
          rewriteSqliteTranscriptEventRowsInTransaction(
            writer,
            resolveSqliteTranscriptScope(scope),
            [
              {
                seq: 1,
                expectedEventJson: JSON.stringify(prompt),
                event: {
                  ...prompt,
                  message: {
                    ...prompt.message,
                    __openclaw: { mirrorIdentity: "native-turn:prompt" },
                  },
                },
              },
            ],
          );
          throw new Error("roll back");
        }, options),
      ).toThrow("roll back");
      expect(readTranscriptGenerationInTransaction(database, scope.sessionId)).toBe(before);
      expect(read().events.slice(1)).toEqual([prompt]);
    } finally {
      restore();
    }
  }));

it("rebuilds navigation after a prompt note when readers only have transcript versions", () =>
  withOpenClawTestState({ label: "annotation-version-only" }, async (state) => {
    const scope = await seedScope(state, "annotation-version-only");
    const prompt = userMessage("prompt", null, "Prompt", 1);
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: 3 },
      prompt,
    ]);
    const database = openOpenClawAgentDatabase(
      toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
    );
    using revisionReads = vi
      .spyOn(admission, "readSqliteDatabaseWriteRevision")
      .mockReturnValue(undefined);
    using sharingCheck = vi
      .spyOn(admission, "canShareSqliteDatabaseAdmissions")
      .mockReturnValue(false);
    const { observed, restore } = observeNavigationScans();
    const read = () => {
      observed.scanned = 0;
      return readSessionTranscriptModelContext(scope, undefined, { maxEvents: 10, maxBytes: 8192 });
    };
    try {
      read();
      read();
      expect(observed.scanned).toBe(0);
      const annotated = {
        ...prompt,
        message: { ...prompt.message, __openclaw: { mirrorIdentity: "native-turn:prompt" } },
      };
      expect(
        await rewriteTranscriptEventRowsExact(scope, {
          expectedGeneration: readTranscriptGenerationInTransaction(database, scope.sessionId)!,
          rows: [{ seq: 1, expectedEventJson: JSON.stringify(prompt), event: annotated }],
        }),
      ).toBeTruthy();
      expect(read().events.slice(1)).toEqual([annotated]);
      expect(observed.scanned).toBeGreaterThan(0);
      expect(revisionReads).toHaveBeenCalled();
      expect(sharingCheck).toHaveBeenCalled();
    } finally {
      restore();
    }
  }));
