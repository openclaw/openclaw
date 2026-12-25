import type { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "../../infra/kysely-sync.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { useHistoryEventScope } from "./session-accessor.sqlite-history.test-support.js";
import { messageEvent } from "./transcript-message.test-support.js";

const fixtureScope = useHistoryEventScope();

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

function makeScope(sessionId: string) {
  return {
    ...fixtureScope,
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
  };
}

function pendingBackgroundResult(id: string, parentId: string | null) {
  return messageEvent(id, parentId, {
    role: "assistant",
    provider: "openclaw",
    model: "automation-result",
    excludeFromContext: true,
    openclawModelPlacement: "pending",
    content: [{ type: "text", text: `pending ${id}` }],
    timestamp: 1,
  });
}

function backgroundPlacement(
  id: string,
  parentId: string,
  afterEntryId: string | null,
  resultEntryIds: string[],
) {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: "2026-12-25T00:00:00.000Z",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId, resultEntryIds },
  };
}

async function appendEvents(
  scope: ReturnType<typeof makeScope>,
  events: readonly Record<string, unknown>[],
) {
  for (const event of events) {
    if (event.type === "message") {
      await appendTranscriptMessage(scope, {
        eventId: event.id as string,
        parentId: event.parentId as string | null,
        message: event.message,
      });
    } else {
      await appendTranscriptEvent(scope, event);
    }
  }
  await waitForSessionTranscriptProjection(scope);
}

function captureDependencyQueryPlans(nativeDb: ReturnType<typeof requireNativeSqliteDatabase>) {
  const prototype: StatementSync = Object.getPrototypeOf(nativeDb.prepare("SELECT 1"));
  const sqls = new Set<string>();
  const spies = (["all", "get", "iterate"] as const).map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(
      new Proxy(original, {
        apply(invoke, statement: StatementSync, args) {
          const result = Reflect.apply(invoke, statement, args);
          const expanded = statement.expandedSQL;
          if (
            !expanded.startsWith("EXPLAIN ") &&
            expanded.toLowerCase().includes('"dependency" as materialized')
          ) {
            sqls.add(expanded);
          }
          return result;
        },
      }),
    );
  });
  return {
    plans() {
      const details: string[] = [];
      for (const sql of sqls) {
        for (const row of nativeDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
          detail?: string;
        }>) {
          if (typeof row.detail === "string") {
            details.push(row.detail);
          }
        }
      }
      return details;
    },
    restore() {
      for (const spy of spies) {
        spy.mockRestore();
      }
    },
  };
}

it("avoids building a full identity NOT IN list when every event has an identity row", async () => {
  const scope = makeScope("dep-plan-indexed");
  await appendEvents(scope, [
    messageEvent("u1", null, { role: "user", content: "hi" }),
    pendingBackgroundResult("bg1", "u1"),
    messageEvent("a1", "bg1", { role: "assistant", content: [{ type: "text", text: "ok" }] }),
    backgroundPlacement("place1", "a1", "a1", ["bg1"]),
    {
      type: "reset",
      id: "r1",
      parentId: "place1",
      reason: "reset",
      timestamp: "2026-12-25T00:00:01.000Z",
    },
    pendingBackgroundResult("bg2", "r1"),
    messageEvent("u2", "bg2", { role: "user", content: "after reset" }),
    messageEvent("a2", "u2", {
      role: "assistant",
      content: [{ type: "text", text: "reply" }],
    }),
  ]);

  const database = openOpenClawAgentDatabase(scope);
  const nativeDb = requireNativeSqliteDatabase(database.db);
  clearNodeSqliteKyselyCacheForDatabase(nativeDb);
  const captured = captureDependencyQueryPlans(nativeDb);
  try {
    const context = readSessionTranscriptBoundedActiveContextCore(scope, {
      maxEvents: 2,
      maxBytes: 64 * 1024,
    });
    const ids = context.events.map((event) => (event as { id?: string }).id);
    expect(ids).toContain("bg2");
    expect(ids).toContain("u2");
    expect(ids).toContain("a2");
    expect(ids).not.toContain("bg1");

    const details = captured.plans();
    expect(details.length).toBeGreaterThan(0);
    expect(
      details.some((detail) =>
        detail.includes("idx_agent_transcript_event_sequence (session_id=?)"),
      ),
    ).toBe(false);
    expect(
      details.some((detail) =>
        detail.includes("idx_agent_transcript_event_sequence (session_id=? AND event_type=?)"),
      ),
    ).toBe(true);
  } finally {
    captured.restore();
    await closeOpenClawAgentDatabaseByPathAsync(database.path);
  }
});

it("falls back cleanly when an active row lacks an identity row (duplicate event_id / missing identity)", async () => {
  const scope = makeScope("dep-plan-missing-identity");
  await appendEvents(scope, [
    messageEvent("u1", null, { role: "user", content: "hi" }),
    pendingBackgroundResult("bg1", "u1"),
    messageEvent("a1", "bg1", { role: "assistant", content: [{ type: "text", text: "ok" }] }),
    {
      type: "reset",
      id: "r1",
      parentId: "a1",
      reason: "reset",
      timestamp: "2026-12-25T00:00:01.000Z",
    },
    messageEvent("u2", "r1", { role: "user", content: "after reset" }),
    messageEvent("a2", "u2", { role: "assistant", content: [{ type: "text", text: "done" }] }),
  ]);

  const database = openOpenClawAgentDatabase(scope);
  const nativeDb = requireNativeSqliteDatabase(database.db);
  try {
    // Simulate a duplicate event_id or legacy unindexed row where an active reset row has no
    // row in transcript_event_identities while seq 0 still has an identity (hasUnindexedPrefix=false).
    nativeDb
      .prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND event_id = 'r1'")
      .run(scope.sessionId);

    const context = readSessionTranscriptBoundedActiveContextCore(scope, {
      maxEvents: 2,
      maxBytes: 64 * 1024,
    });
    const ids = context.events.map((event) => (event as { id?: string }).id);
    // Reset r1 clears pending bg1 even though r1 has no identity row.
    expect(ids).not.toContain("bg1");
    expect(ids).toContain("u2");
    expect(ids).toContain("a2");
  } finally {
    await closeOpenClawAgentDatabaseByPathAsync(database.path);
  }
});
