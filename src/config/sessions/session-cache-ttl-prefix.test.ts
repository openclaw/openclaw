import type { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { compareValidSemver } from "../../infra/semver.js";
import { resolveZstdCodec } from "../../infra/zstd-codec.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import { clearHistoryNavigation } from "./session-accessor.sqlite-history.test-support.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readCacheTtlProjectionPrefix } from "./session-cache-ttl-prefix.js";
import { createSessionCompoundWorkerFixture } from "./session-compound-worker.test-support.js";
import { reconcileSessionTranscriptIndexes } from "./session-transcript-reconcile.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { messageEvent } from "./transcript-message.test-support.js";

type Fixture = Pick<ReturnType<typeof createSessionCompoundWorkerFixture>, "database" | "scope">;
function checkpoint(id: string, parentId: string | null, data: Record<string, unknown>) {
  return { type: "custom", id, parentId, customType: "openclaw.cache-ttl", data };
}
function frozenData(text: string) {
  return {
    prunedToolResults: [],
    ambiguousToolResultBaseKeys: [],
    frozenToolResults: [{ key: "synthetic-tool", sourceHash: "synthetic-hash", texts: [text] }],
  };
}
function append(
  { database, scope }: Fixture,
  events: Parameters<typeof appendTranscriptEventsInTransaction>[2],
) {
  runOpenClawAgentWriteTransaction(
    () =>
      appendTranscriptEventsInTransaction(database, scope, events, {
        scheduleProjectionReconcile: false,
      }),
    { agentId: database.agentId, path: database.path },
  );
}
function expectCompressed({ database, scope }: Fixture, count: number) {
  expect(
    database.db
      .prepare(
        "SELECT COUNT(*) AS count FROM transcript_events WHERE session_id = ? AND event_zstd IS NOT NULL",
      )
      .get(scope.sessionId),
  ).toEqual({ count });
}
function prefixAt(
  scope: Fixture["scope"],
  anchor: ReturnType<typeof messageEvent>,
  activePosition?: number,
) {
  return withCurrentProjectionSnapshot(scope, (projection) =>
    readCacheTtlProjectionPrefix(projection, {
      activePosition: activePosition ?? projection.state.activeEventCount - 1,
      id: anchor.id,
      entry: anchor,
    }),
  );
}

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "selects cache-TTL dependencies without repeated identity scans (analyzed=%s, legacy=%s)",
  async (analyzed, legacy) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { database, scope } = createSessionCompoundWorkerFixture();
      const marker = checkpoint("checkpoint", null, {
        prunedToolResults: [{ key: "synthetic-tool", mode: "soft" }],
        ambiguousToolResultBaseKeys: [],
        frozenToolResults: [],
      });
      const messages = Array.from({ length: 1_000 }, (_, index) =>
        messageEvent(`message-${index}`, index === 0 ? marker.id : `message-${index - 1}`, {
          role: "user",
          content: `synthetic-${index}`,
        }),
      );
      runOpenClawAgentWriteTransaction(
        () => {
          appendTranscriptEventsInTransaction(
            database,
            scope,
            [{ type: "session", id: scope.sessionId, version: 3 }, marker, ...messages],
            { scheduleProjectionReconcile: false },
          );
          if (legacy) {
            database.db
              .prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND seq = 0")
              .run(scope.sessionId);
          }
          if (analyzed) {
            clearHistoryNavigation(database, scope.sessionId);
          }
        },
        { agentId: database.agentId, path: database.path },
      );
      if (analyzed) {
        database.db.exec("ANALYZE");
      }
      const prepare = database.db.prepare.bind(database.db);
      const statements = new Map<StatementSync, string>();
      const spy = vi.spyOn(database.db, "prepare").mockImplementation((query) => {
        const statement = prepare(query);
        if (
          query.includes('"transcript_event_identities"') &&
          statement.columns().some(({ name }) => name === "navigation_valid")
        ) {
          statements.set(statement, statement.expandedSQL);
          const observe = <Method extends "all" | "get" | "iterate">(
            observed: Pick<StatementSync, Method | "expandedSQL">,
            method: Method,
          ) => {
            observed[method] = new Proxy(observed[method], {
              apply(invoke, receiver: StatementSync, args) {
                const result = Reflect.apply(invoke, receiver, args);
                statements.set(statement, observed.expandedSQL);
                return result;
              },
            });
          };
          for (const method of ["all", "get", "iterate"] as const) {
            observe(statement, method);
          }
        }
        return statement;
      });
      try {
        const anchor = messages.at(-1)!;
        expect(prefixAt(scope, anchor, messages.length)).toEqual({
          anchorIds: [anchor.id],
          entries: [marker],
        });
        const plans = [...statements.values()].map((query) =>
          prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all()
            .map(({ detail }) => String(detail)),
        );
        if (legacy) {
          expect(plans).toHaveLength(1);
          expect(
            plans[0]!.some((detail) => detail.includes("(session_id=? AND seq=?) LEFT-JOIN")),
          ).toBe(true);
        } else {
          expect(plans).toHaveLength(2);
          const [newest, bounded] = plans.map((plan) =>
            plan
              .slice(
                0,
                plan.findIndex((detail) => detail.startsWith("SEARCH event ")),
              )
              .filter((detail) => /^(?:SEARCH|USE TEMP B-TREE) /u.test(detail)),
          );
          expect(newest![0]).toMatch(/\(session_id=\? AND event_type=\? AND seq<\?\)/u);
          expect(newest!.some((detail) => detail.startsWith("USE TEMP B-TREE"))).toBe(false);
          expect(bounded![0]).toMatch(
            /\(session_id=\? AND active_position>\? AND active_position<\?\)/u,
          );
        }
      } finally {
        spy.mockRestore();
      }
    });
  },
);

it("follows branch order when a later-written checkpoint is an ancestor", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { database, scope } = createSessionCompoundWorkerFixture();
    const newest = checkpoint("branch-newest", "written-last", frozenData("newest"));
    const ancestor = checkpoint("written-last", null, frozenData("ancestor"));
    const anchor = messageEvent("current-message", newest.id, {
      role: "user",
      content: "synthetic request",
    });
    append({ database, scope }, [
      { type: "session", id: scope.sessionId, version: 3 },
      newest,
      ancestor,
      anchor,
    ]);
    await reconcileSessionTranscriptIndexes({
      agentId: scope.agentId,
      path: database.path,
      env: state.env,
      preferredSessionId: scope.sessionId,
    });
    expect(
      database.db
        .prepare(
          "SELECT event_seq FROM session_transcript_active_events WHERE session_id = ? ORDER BY active_position",
        )
        .all(scope.sessionId)
        .map((row) => row.event_seq),
    ).toEqual([2, 1, 3]);
    expect(prefixAt(scope, anchor)).toEqual({ anchorIds: [anchor.id], entries: [newest] });
  });
});

it("reads the live cache-TTL prefix without decoding obsolete checkpoints", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { database, scope } = createSessionCompoundWorkerFixture();
    const data = frozenData("synthetic cached result ".repeat(256));
    const obsolete = Array.from({ length: 64 }, (_, index) =>
      checkpoint(`obsolete-${index}`, index === 0 ? null : `obsolete-${index - 1}`, data),
    );
    const marker = checkpoint("current-checkpoint", obsolete.at(-1)!.id, data);
    const delta = checkpoint("current-delta", marker.id, {
      cacheTtlDelta: {
        prunedToolResults: { set: [{ key: "new-tool", mode: "soft" }], remove: [] },
        ambiguousToolResultBaseKeys: { set: [], remove: [] },
        frozenToolResults: { set: [], remove: [] },
      },
    });
    const touch = checkpoint("current-touch", delta.id, { timestamp: 1 });
    const anchor = messageEvent("current-message", touch.id, {
      role: "user",
      content: "synthetic request",
    });
    append({ database, scope }, [
      { type: "session", id: scope.sessionId, version: 3 },
      ...obsolete,
      marker,
      delta,
      touch,
      anchor,
    ]);
    expectCompressed({ database, scope }, obsolete.length + 1);
    const db = database.db;
    const { version } = db.prepare("SELECT sqlite_version() AS version").get()!;
    const visited = new Set<number>();
    db.function("observe_cache_ttl_event", (seq) => {
      visited.add(Number(seq));
      return 1;
    });
    const decompress = vi.spyOn(resolveZstdCodec(), "decompress");
    try {
      const prefix = withCurrentProjectionSnapshot(scope, (projection) => {
        db.exec(`CREATE TEMP VIEW transcript_events AS
          SELECT * FROM main.transcript_events WHERE observe_cache_ttl_event(seq)`);
        try {
          return readCacheTtlProjectionPrefix(projection, {
            activePosition: projection.state.activeEventCount - 1,
            id: anchor.id,
            entry: anchor,
          });
        } finally {
          db.exec("DROP VIEW temp.transcript_events");
        }
      });
      expect(prefix).toEqual({ anchorIds: [anchor.id], entries: [marker, delta] });
      expect(decompress).toHaveBeenCalledTimes(1);
      if ((compareValidSemver(String(version), "3.47.0") ?? -1) >= 0) {
        expect(visited.has(obsolete.length + 1)).toBe(true);
        expect(visited.has(1)).toBe(false);
      }
    } finally {
      decompress.mockRestore();
    }
  });
});

it("hydrates a checkpoint-heavy transcript within the native worker heap limit", async ({
  signal,
}) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { database, scope } = createSessionCompoundWorkerFixture();
    const obsoleteCount = 512;
    const data = frozenData("x".repeat(2 * 1024 * 1024));
    const marker = checkpoint("current-checkpoint", `obsolete-${obsoleteCount - 1}`, data);
    const anchor = messageEvent("current-message", marker.id, {
      role: "user",
      content: "synthetic request",
    });
    append(
      { database, scope },
      (function* () {
        yield { type: "session", id: scope.sessionId, version: 3 };
        for (let index = 0; index < obsoleteCount; index++) {
          yield checkpoint(`obsolete-${index}`, index === 0 ? null : `obsolete-${index - 1}`, data);
        }
        yield marker;
        yield anchor;
      })(),
    );
    expectCompressed({ database, scope }, obsoleteCount + 1);
    await reconcileSessionTranscriptIndexes({
      agentId: scope.agentId,
      path: database.path,
      env: state.env,
      preferredSessionId: scope.sessionId,
      signal,
    });

    const result = await withSessionHistoryWorkerDatabase(
      { agentId: scope.agentId, path: database.path, env: state.env },
      (owner) =>
        owner.readTranscript(
          {
            target: scope,
            resolvedScope: {
              agentId: scope.agentId,
              path: database.path,
              sessionId: scope.sessionId,
              sessionKey: scope.sessionKey,
            },
            limits: { maxBytes: 1024, maxEvents: 1 },
          },
          signal,
        ),
    );
    if (result.kind !== "bounded") {
      throw new Error("Expected bounded worker hydration");
    }
    expect(result.snapshot.events).toHaveLength(2);
    expect(result.snapshot.events).toContainEqual(anchor);
    expect(result.snapshot.cacheTtlProjectionPrefixes).toEqual([
      { anchorIds: [anchor.id], entries: [marker] },
    ]);
  });
});
