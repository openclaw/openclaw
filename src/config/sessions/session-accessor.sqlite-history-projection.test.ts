import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  waitForSessionTranscriptProjection,
} from "./session-accessor.js";
import {
  buildVisibleHistoryProjection,
  resolveHistoryMessageSequence,
  resolveVisibleHistoryMessageSequenceAt,
} from "./session-accessor.sqlite-history-projection.js";
import {
  persistHistory,
  useHistoryEventScope,
} from "./session-accessor.sqlite-history.test-support.js";
import {
  readCurrentProjectionSnapshot,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { resolveVisibleMessagePositions } from "./session-accessor.sqlite-reset-window.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { transcriptMessage } from "./transcript-message.test-support.js";

const scope = useHistoryEventScope();
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(clearRuntimeConfigSnapshot);

function zeroOverflowPages(file: string): number {
  const rebuild = new DatabaseSync(file);
  rebuild.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
  rebuild.close();
  const inspect = new DatabaseSync(file, { readOnly: true });
  const pageSize = Number(inspect.prepare("PRAGMA page_size").get()?.page_size);
  const pages = inspect
    .prepare("SELECT pageno FROM dbstat WHERE name = 'transcript_events' AND pagetype = 'overflow'")
    .all()
    .map(({ pageno }) => Number(pageno));
  inspect.close();
  const handle = fs.openSync(file, "r+");
  try {
    for (const page of pages) {
      fs.writeSync(handle, Buffer.alloc(pageSize), 0, pageSize, (page - 1) * pageSize);
    }
  } finally {
    fs.closeSync(handle);
  }
  return pages.length;
}

function captureBoundaryQuery(): string {
  const resolved = resolveSqliteTranscriptScope(scope);
  const probe = new DatabaseSync(":memory:");
  const prototype: StatementSync = Object.getPrototypeOf(probe.prepare("SELECT 1"));
  probe.close();
  const boundaryQueries: string[] = [];
  const spies = (["all", "get", "iterate"] as const).map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(
      new Proxy(original, {
        apply(invoke, statement: StatementSync, args) {
          const result = Reflect.apply(invoke, statement, args);
          if (statement.columns().some(({ name }) => name === "following_message_position")) {
            boundaryQueries.push(statement.expandedSQL);
          }
          return result;
        },
      }),
    );
  });
  try {
    withOpenClawAgentDatabaseReadOnly(
      (database) =>
        readCurrentProjectionSnapshot(database, resolved, (projection) =>
          buildVisibleHistoryProjection(projection),
        ),
      toDatabaseOptions(resolved),
    );
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
  expect(boundaryQueries).toHaveLength(1);
  return boundaryQueries[0]!;
}

it("reads history boundary sizes without the payload overflow pages", async () => {
  await persistHistory(scope, [transcriptMessage("seed", null, { role: "user", content: "seed" })]);
  await appendTranscriptEvent(scope, {
    type: "compaction",
    id: "large-summary",
    parentId: "seed",
    summary: `\u0001${"Summary of earlier turns. ".repeat(12_000)}`,
  });
  await persistHistory(scope, [
    transcriptMessage("after", "large-summary", { role: "user", content: "after" }),
  ]);
  await waitForSessionTranscriptProjection(scope);
  const database = openOpenClawAgentDatabase({ agentId: scope.agentId, env: scope.env });
  const stored = database.db
    .prepare(
      `SELECT event_json IS NOT NULL AS identity, octet_length(event_json) AS bytes
       FROM transcript_events WHERE session_id = ? AND event_json LIKE '%"large-summary"%'`,
    )
    .get(scope.sessionId);
  expect(stored).toMatchObject({ identity: 1 });
  expect(Number(stored?.bytes)).toBeGreaterThan(256 * 1024);
  const boundaryQuery = captureBoundaryQuery();

  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-history-bytes-"));
  const copy = path.join(copyDir, "agent.sqlite");
  try {
    database.db.prepare("VACUUM INTO ?").run(copy);
    expect(zeroOverflowPages(copy)).toBeGreaterThan(0);
    const damaged = new DatabaseSync(copy, { readOnly: true });
    try {
      expect(() =>
        damaged
          .prepare(
            "SELECT event_utf8_bytes FROM transcript_events WHERE session_id = ? AND event_json IS NOT NULL ORDER BY octet_length(event_json) DESC LIMIT 1",
          )
          .get(scope.sessionId),
      ).toThrow(/malformed/u);
      expect(damaged.prepare(boundaryQuery).all()).toEqual([
        expect.objectContaining({
          event_id: "large-summary",
          serialized_bytes: Number(stored?.bytes) + 1,
        }),
      ]);
    } finally {
      damaged.close();
    }
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

function readProjection<T>(
  target: typeof scope,
  read: (projection: CurrentTranscriptProjection) => T,
): T {
  const resolved = resolveSqliteTranscriptScope(target);
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => readCurrentProjectionSnapshot(database, resolved, read),
    toDatabaseOptions(resolved),
  );
  if (!result.found || result.value.kind !== "value") {
    throw new Error("projection unavailable");
  }
  return result.value.value;
}

function projectedSequence(projection: CurrentTranscriptProjection, messagePosition: number) {
  return resolveHistoryMessageSequence(
    resolveVisibleMessagePositions(projection),
    buildVisibleHistoryProjection(projection),
    messagePosition,
  );
}

it("stamps each committed append with the seq the visible history projection assigns", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    let state = seed * 2_654_435_761;
    const random = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    const target = { ...scope, sessionId: `seq-${seed}`, sessionKey: `agent:main:seq-${seed}` };
    const messageIds: string[] = [];
    let parentId: string | null = null;
    for (let step = 0; step < 60; step += 1) {
      const id = `e${step}`;
      const roll = random();
      if (roll < 0.62 || messageIds.length === 0) {
        const role = roll < 0.06 ? "toolResult" : step % 2 ? "assistant" : "user";
        const message =
          role === "toolResult"
            ? { role, toolCallId: `call-${step}`, toolName: "read", content: [], isError: false }
            : { role, content: `${role} ${step}` };
        const appended = await appendTranscriptMessage(target, { eventId: id, parentId, message });
        const anchor = appended.anchor!;
        await waitForSessionTranscriptProjection(target);
        const expected = readProjection(target, (projection) =>
          projectedSequence(projection, anchor.activeMessagePosition),
        );
        expect({ seed, step, seq: anchor.displaySeq }).toEqual({ seed, step, seq: expected });
        messageIds.push(id);
      } else if (roll < 0.7) {
        await appendTranscriptEvent(target, {
          type: "custom",
          id,
          parentId,
          customType: "openclaw:bootstrap-context:full",
        });
      } else if (roll < 0.78) {
        await appendTranscriptEvent(target, {
          type: "custom_message",
          id,
          parentId,
          customType: "note",
          content: `note ${step}`,
          display: random() < 0.6,
        });
      } else if (roll < 0.9) {
        await appendTranscriptEvent(target, {
          type: "compaction",
          id,
          parentId,
          summary: `summary ${step}`,
          firstKeptEntryId: messageIds[Math.floor(random() * messageIds.length)],
          tokensBefore: 1,
        });
      } else {
        await appendTranscriptEvent(target, {
          type: "reset",
          id,
          parentId,
          reason: "reset",
          timestamp: new Date().toISOString(),
        });
      }
      parentId = id;
    }
    await waitForSessionTranscriptProjection(target);
    readProjection(target, (projection) => {
      for (let position = 0; position < projection.state.activeMessageCount; position += 1) {
        const expected = projectedSequence(projection, position);
        if (expected === undefined) {
          continue;
        }
        const active = projection.database.db
          .prepare(
            "SELECT active_position FROM session_transcript_active_events WHERE session_id = ? AND message_position = ?",
          )
          .get(target.sessionId, position) as { active_position: number };
        expect({ seed, position, seq: expected }).toEqual({
          seed,
          position,
          seq: resolveVisibleHistoryMessageSequenceAt(projection, {
            activePosition: active.active_position,
            messagePosition: position,
          }),
        });
      }
    });
  }
});
