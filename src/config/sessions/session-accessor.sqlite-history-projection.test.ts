import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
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
import { readTranscriptEventRows } from "./session-accessor.sqlite-read.js";
import { resolveVisibleMessagePositions } from "./session-accessor.sqlite-reset-window.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { rewriteSqliteTranscriptEventRowsInTransaction } from "./session-accessor.sqlite-transcript-rewrite.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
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

type GeneratedEvent = Record<string, unknown> & { id: string; parentId: string | null };

async function appendAndCheck(
  target: typeof scope,
  label: object,
  id: string,
  parentId: string | null,
  message: Record<string, unknown>,
) {
  await waitForSessionTranscriptProjection(target);
  const appended = await appendTranscriptMessage(target, { eventId: id, parentId, message });
  const anchor = appended.anchor;
  if (!anchor) {
    expect({ ...label, anchored: false }).toEqual({ ...label, anchored: !("fork" in label) });
    return;
  }
  await waitForSessionTranscriptProjection(target);
  const expected = readProjection(target, (projection) =>
    projectedSequence(projection, anchor.activeMessagePosition),
  );
  expect({ ...label, seq: anchor.displaySeq }).toEqual({ ...label, seq: expected });
}

it("stamps each committed append with the seq the visible history projection assigns", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    let state = seed * 2_654_435_761;
    const random = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    const target = { ...scope, sessionId: `seq-${seed}`, sessionKey: `agent:main:seq-${seed}` };
    const events: GeneratedEvent[] = [];
    const messageIds: string[] = [];
    let parentId: string | null = null;
    for (let step = 0; step < 70; step += 1) {
      const id = `e${step}`;
      const roll = random();
      const label = { seed, step };
      if (roll < 0.5 || messageIds.length === 0) {
        const role = roll < 0.05 ? "toolResult" : step % 2 ? "assistant" : "user";
        const message =
          role === "toolResult"
            ? { role, toolCallId: `call-${step}`, toolName: "read", content: [], isError: false }
            : { role, content: `${role} ${step}` };
        await appendAndCheck(target, label, id, parentId, message);
        events.push({ type: "message", id, parentId, message });
        messageIds.push(id);
      } else if (roll < 0.56) {
        const forkParent = messageIds[Math.floor(random() * messageIds.length)]!;
        const message = { role: "user", content: `fork ${step}` };
        await appendAndCheck(target, { ...label, fork: forkParent }, id, forkParent, message);
        events.push({ type: "message", id, parentId: forkParent, message });
        messageIds.push(id);
      } else if (roll < 0.6) {
        const custom = events.filter((event) => event.type === "custom_message");
        const flipped = custom[Math.floor(random() * custom.length)];
        if (flipped) {
          flipped.display = !flipped.display;
          await replaceTranscriptEvents(target, [
            { type: "session", version: 3, id: target.sessionId },
            ...events,
          ]);
        }
        continue;
      } else {
        let event: GeneratedEvent;
        if (roll < 0.66) {
          event = { type: "custom", id, parentId, customType: "openclaw:bootstrap-context:full" };
        } else if (roll < 0.76) {
          event = {
            type: "custom_message",
            id,
            parentId,
            customType: "note",
            content: `note ${step}`,
            display: random() < 0.6,
          };
        } else if (roll < 0.9) {
          event = {
            type: "compaction",
            id,
            parentId,
            summary: `summary ${step}`,
            firstKeptEntryId: messageIds[Math.floor(random() * messageIds.length)],
            tokensBefore: 1,
          };
        } else {
          event = {
            type: "reset",
            id,
            parentId,
            reason: "reset",
            timestamp: new Date().toISOString(),
          };
        }
        await appendTranscriptEvent(target, event);
        events.push(event);
      }
      parentId = id;
    }
    await waitForSessionTranscriptProjection(target);
    readProjection(target, (projection) => {
      const position = projection.state.activeMessageCount - 1;
      const active = projection.database.db
        .prepare(
          "SELECT active.event_seq AS raw_seq, identity.event_id FROM session_transcript_active_events AS active JOIN transcript_event_identities AS identity ON identity.session_id = active.session_id AND identity.seq = active.event_seq WHERE active.session_id = ? AND active.message_position = ?",
        )
        .get(target.sessionId, position) as { raw_seq: number; event_id: string };
      expect({ seed, seq: projectedSequence(projection, position) }).toEqual({
        seed,
        seq: resolveVisibleHistoryMessageSequenceAt(projection, {
          rawSeq: active.raw_seq,
          entryId: active.event_id,
          messagePosition: position,
        }),
      });
    });
  }
});

function stampTail(target: typeof scope): number | undefined {
  const resolved = resolveSqliteTranscriptScope(target);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  const result = readCurrentProjectionSnapshot(database, resolved, (projection) => {
    const position = projection.state.activeMessageCount - 1;
    const active = projection.database.db
      .prepare(
        "SELECT active.event_seq AS raw_seq, identity.event_id FROM session_transcript_active_events AS active JOIN transcript_event_identities AS identity ON identity.session_id = active.session_id AND identity.seq = active.event_seq WHERE active.session_id = ? AND active.message_position = ?",
      )
      .get(target.sessionId, position) as { raw_seq: number; event_id: string };
    return {
      projected: projectedSequence(projection, position),
      stamped: resolveVisibleHistoryMessageSequenceAt(projection, {
        rawSeq: active.raw_seq,
        entryId: active.event_id,
        messagePosition: position,
      }),
    };
  });
  if (result.kind !== "value") {
    throw new Error("projection unavailable");
  }
  expect(result.value.stamped).toBe(result.value.projected);
  return result.value.stamped;
}

it("stamps plain appends after boundaries with the projected history seq", async () => {
  const target = { ...scope, sessionId: "seq-work", sessionKey: "agent:main:seq-work" };
  let parentId: string | null = null;
  for (let index = 0; index < 40; index += 1) {
    const id = `w${index}`;
    if (index % 4 === 3) {
      await appendTranscriptEvent(target, {
        type: "compaction",
        id,
        parentId,
        summary: `summary ${index}`,
        firstKeptEntryId: `w${index - 1}`,
        tokensBefore: 1,
      });
    } else {
      await appendTranscriptMessage(target, {
        eventId: id,
        parentId,
        message: { role: index % 2 ? "assistant" : "user", content: `m ${index}` },
      });
    }
    parentId = id;
  }
  await waitForSessionTranscriptProjection(target);
  const stamp = () => stampTail(target);
  const cold = stamp();
  expect(cold).toBeTypeOf("number");
  const seqs: Array<number | undefined> = [];
  for (let index = 0; index < 10; index += 1) {
    const id = `plain-${index}`;
    await appendTranscriptMessage(target, {
      eventId: id,
      parentId,
      message: { role: index % 2 ? "assistant" : "user", content: `plain ${index}` },
    });
    await waitForSessionTranscriptProjection(target);
    seqs.push(stamp());
    parentId = id;
  }
  expect(seqs[0]).toBe((cold ?? 0) + 2);
  expect(seqs).toEqual(seqs.map((_, index) => (seqs[0] ?? 0) + index));
});

it("recounts visible boundaries only after a rewrite that can change them", async () => {
  const target = { ...scope, sessionId: "seq-rewrite", sessionKey: "agent:main:seq-rewrite" };
  let parentId: string | null = null;
  for (let index = 0; index < 21; index += 1) {
    const id = `r${index}`;
    await (index % 4 === 3
      ? appendTranscriptEvent(target, {
          type: "custom_message",
          id,
          parentId,
          customType: "note",
          content: `note ${index}`,
          display: true,
        })
      : appendTranscriptMessage(target, {
          eventId: id,
          parentId,
          message: { role: "user", content: `m ${index}` },
        }));
    parentId = id;
  }
  await waitForSessionTranscriptProjection(target);
  const resolved = resolveSqliteTranscriptScope(target);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  const rewrite = (id: string, change: (json: string) => string, fail = false) =>
    runOpenClawAgentWriteTransaction((owner) => {
      const row = readTranscriptEventRows(owner, target.sessionId).find(
        ({ eventJson }) => JSON.parse(eventJson).id === id,
      )!;
      const generation = rewriteSqliteTranscriptEventRowsInTransaction(owner, resolved, [
        {
          seq: row.seq,
          expectedEventJson: row.eventJson,
          event: JSON.parse(change(row.eventJson)),
        },
      ]);
      expect(generation).toEqual(expect.any(String));
      if (fail) {
        throw new Error("rolled back");
      }
    }, toDatabaseOptions(resolved));
  const recordPrompt = (json: string) => {
    const event = JSON.parse(json);
    event.message = prepareModelPromptProjection(event.message, `prompt for ${event.id}`);
    return JSON.stringify(event);
  };
  const stampAndCount = () => {
    const probe = new DatabaseSync(":memory:");
    const prototype: StatementSync = Object.getPrototypeOf(probe.prepare("SELECT 1"));
    probe.close();
    let counts = 0;
    const spies = (["all", "get", "iterate"] as const).map((method) => {
      const original = prototype[method];
      return vi.spyOn(prototype, method).mockImplementation(
        new Proxy(original, {
          apply(invoke, statement: StatementSync, args) {
            const result = Reflect.apply(invoke, statement, args);
            const names = statement.columns().map(({ name }) => name);
            if (names.join() === "event_count,navigation_valid") {
              counts += 1;
            }
            return result;
          },
        }),
      );
    });
    try {
      return { seq: stampTail(target), counts };
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  };

  const { seq } = stampAndCount();
  expect(seq).toBe(21);
  rewrite("r20", recordPrompt);
  expect(stampAndCount()).toEqual({ seq, counts: 0 });
  expect(() => rewrite("r18", recordPrompt, true)).toThrow("rolled back");
  expect(stampAndCount()).toEqual({ seq, counts: 1 });
  rewrite("r3", (json) => json.replace('"display":true', '"display":false'));
  await waitForSessionTranscriptProjection(target);
  expect(stampAndCount()).toEqual({ seq: 20, counts: 1 });
});
