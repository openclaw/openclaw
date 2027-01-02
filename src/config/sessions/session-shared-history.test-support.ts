import path from "node:path";
import { expect } from "vitest";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { readSessionTranscriptBoundedActiveContextCore } from "./session-accessor.sqlite-active-context.js";
import { readSessionTranscriptVisibleMessageDeltaCore } from "./session-accessor.sqlite-active-events.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readTranscriptRawDelta } from "./session-accessor.sqlite-delta.js";
import { deleteSqliteSessionStateRows } from "./session-accessor.sqlite-lifecycle-state.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import {
  appendTranscriptEventsInTransaction,
  replaceSqliteTranscriptEventsInTransaction,
  rewriteSqliteTranscriptEventRowsInTransaction,
} from "./session-accessor.sqlite-transcript-store.js";
import { replaceSqliteTranscriptSuffixInTransaction } from "./session-accessor.sqlite-transcript-suffix.js";
import { deleteDetachedSessionStateUnitInTransaction } from "./session-deleted-state.kernel.js";
import { backfillTranscriptActiveFactsBatchInTransaction } from "./session-transcript-active-facts-backfill.worker.js";
import {
  transcriptScope,
  type WithTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import {
  appendPreparedSessionTranscriptProjectionChunkInTransaction,
  claimPreparedSessionTranscriptProjectionInTransaction,
  deletePreparedSessionTranscriptProjectionChunkInTransaction,
  finalizePreparedSessionTranscriptProjectionInTransaction,
  prepareSessionTranscriptProjection,
} from "./session-transcript-projection-rebuild.js";
import { readSessionTranscriptReplayGroupsCore } from "./session-transcript-replay.kernel.js";
import { messageEvent } from "./transcript-message.test-support.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";
import { appendSharedFork } from "./transcript-v2-fork.test-support.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type Stored = { seq: number; json: string; event: Record<string, unknown> };
type Side = { database: OpenClawAgentDatabase; shared: boolean };

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function readEvents({ database }: Side, sessionId: string): Stored[] {
  return executeSqliteQuerySync(
    database.db,
    getTranscriptKysely<DB>(database.db)
      .selectFrom("transcript_events")
      .select(["seq", "event_json"])
      .where("session_id", "=", sessionId)
      .orderBy("seq"),
  ).rows.map((row) => ({
    seq: row.seq,
    json: row.event_json!,
    event: JSON.parse(row.event_json!) as Record<string, unknown>,
  }));
}

function logical(side: Side, sessionId: string) {
  const { database, shared } = side;
  const db = getTranscriptKysely<DB>(database.db);
  const rows = (query: Parameters<typeof executeSqliteQuerySync>[1]) =>
    executeSqliteQuerySync(database.db, query).rows;
  const search = shared
    ? `SELECT m.message_id, c.text, c.role FROM session_transcript_fts_rows AS m
         JOIN session_transcript_fts AS c ON c.rowid = m.id
         WHERE m.session_id = ?
       UNION ALL SELECT m.message_id, c.text, c.role FROM transcript_v2_ranges AS r
         JOIN session_transcript_fts_rows AS m ON m.session_id = r.owner_id
         JOIN transcript_event_identities AS i
           ON i.session_id = m.session_id AND i.event_id = m.message_id
         JOIN session_transcript_fts AS c ON c.rowid = m.id
         WHERE r.session_id = ? AND i.seq >= r.first_seq AND i.seq < r.end_seq
       ORDER BY 1, 2`
    : `SELECT m.message_id, c.text, c.role FROM session_transcript_fts_rows AS m
         JOIN session_transcript_fts AS c ON c.rowid = m.id WHERE m.session_id = ? ORDER BY 1, 2`;
  return {
    events: readEvents(side, sessionId).map(({ seq, json }) => [seq, json]),
    identities: rows(
      db
        .selectFrom("transcript_event_identities")
        .select(["event_id", "seq", "event_type", "parent_id", "message_idempotency_key"])
        .where("session_id", "=", sessionId)
        .orderBy("seq"),
    ),
    active: rows(
      db
        .selectFrom("session_transcript_active_events")
        .select(["active_position", "event_seq", "message_position", "context_eligible"])
        .where("session_id", "=", sessionId)
        .orderBy("active_position"),
    ),
    facts: rows(
      db
        .selectFrom("session_transcript_active_event_facts")
        .select(["seq", "serialized_bytes", "dependency_navigation_json"])
        .where("session_id", "=", sessionId)
        .orderBy("seq"),
    ),
    state: rows(
      db
        .selectFrom("session_transcript_index_state")
        .select(["active_event_count", "active_message_count", "indexed_seq", "leaf_event_id"])
        .select("needs_rebuild")
        .where("session_id", "=", sessionId),
    ),
    search: database.db.prepare(search).all(...(shared ? [sessionId, sessionId] : [sessionId])),
  };
}

type Cursors = { visible?: string; raw?: string };

function decodeCursor(cursor: string) {
  const { generation, ...position } = JSON.parse(
    Buffer.from(cursor, "base64url").toString("utf8"),
  ) as { generation: string } & Record<string, unknown>;
  expect(generation).toBeTruthy();
  return position;
}

function followHistory({ database }: Side, sessionId: string, cursors: Cursors) {
  const scope = transcriptScope(process.env, sessionId, database.path);
  const follow = (
    kind: keyof Cursors,
    read: (cursor?: string) => { kind: string; cursor?: string; hasMore?: boolean },
  ) => {
    const pages: unknown[] = [];
    for (let more = true; more;) {
      try {
        const page = read(cursors[kind]);
        cursors[kind] = page.cursor;
        pages.push({ ...page, cursor: page.cursor && decodeCursor(page.cursor) });
        more = page.kind === "reset" || page.hasMore === true;
      } catch (error) {
        pages.push(String(error).replaceAll(database.path, "store"));
        more = false;
      }
      expect(pages.length).toBeLessThan(200);
    }
    return pages;
  };
  return {
    visible: follow("visible", (cursor) =>
      readSessionTranscriptVisibleMessageDeltaCore(scope, { cursor, maxMessages: 3 }),
    ),
    raw: follow("raw", (cursor) => readTranscriptRawDelta(scope, { cursor, maxEvents: 4 })),
  };
}

function replayHistory(side: Side, sessionId: string) {
  const entryIds = readEvents(side, sessionId)
    .filter(({ event }) => (event.message as { role?: string } | undefined)?.role === "user")
    .map(({ event }) => String(event.id));
  try {
    return readSessionTranscriptReplayGroupsCore(
      transcriptScope(process.env, sessionId, side.database.path),
      { entryIds, maxBytes: 1_000_000 },
    );
  } catch (error) {
    return String(error).replaceAll(side.database.path, "store");
  }
}

function readContexts(side: Side, sessionId: string) {
  const scope = transcriptScope(process.env, sessionId, side.database.path);
  return [1, 3, 200].map((maxEvents) => {
    const limits = { maxEvents, maxBytes: 1_000_000 };
    const {
      version: _version,
      transcriptMutationAt: _changedAt,
      ...active
    } = readSessionTranscriptBoundedActiveContextCore(scope, limits);
    return { active, model: readSessionTranscriptModelContext(scope, undefined, limits).events };
  });
}

const steps = {
  append(side: Side, id: string, events: TranscriptEvent[]) {
    const { database, shared } = side;
    appendTranscriptEventsInTransaction(
      database,
      transcriptScope(process.env, id, database.path),
      events,
      shared ? { transcriptStorage: "v2" } : {},
    );
  },
  retry(side: Side, id: string, event: TranscriptEvent) {
    const { database, shared } = side;
    appendTranscriptEventsInTransaction(
      database,
      transcriptScope(process.env, id, database.path),
      [event],
      { idempotencyKeyMode: "relocate-owner", ...(shared ? { transcriptStorage: "v2" } : {}) },
    );
  },
  backfill(side: Side, id: string) {
    let afterPosition = -1;
    for (let done = false; !done;) {
      ({ done, afterPosition } = backfillTranscriptActiveFactsBatchInTransaction(side.database.db, {
        sessionId: id,
        afterPosition,
      }));
    }
  },
  rewrite(side: Side, id: string, seq: number, change: (event: Record<string, unknown>) => void) {
    const stored = readEvents(side, id).find((row) => row.seq === seq)!;
    const event = structuredClone(stored.event);
    change(event);
    rewriteSqliteTranscriptEventRowsInTransaction(
      side.database,
      { ...transcriptScope(process.env, id, side.database.path), path: side.database.path },
      [{ seq, event, expectedEventJson: stored.json }],
    );
  },
  suffix(side: Side, id: string, keep: number, tail: TranscriptEvent[]) {
    const events = readEvents(side, id).map((row) => row.event);
    replaceSqliteTranscriptSuffixInTransaction(
      side.database,
      { ...transcriptScope(process.env, id, side.database.path), path: side.database.path },
      { expectedEvents: events, nextEvents: [...events.slice(0, keep), ...tail] },
    );
  },
  replace(side: Side, id: string, events: TranscriptEvent[]) {
    replaceSqliteTranscriptEventsInTransaction(
      side.database,
      transcriptScope(process.env, id, side.database.path),
      events,
    );
  },
  rewind(side: Side, id: string, targetId: string, leafId: string) {
    const stored = readEvents(side, id);
    const tree = scanSessionTranscriptTree(
      stored
        .filter((row) => row.seq > 0)
        .map((row) => Object.assign({}, row.event, { seq: row.seq })),
    );
    appendTranscriptEventsInTransaction(
      side.database,
      transcriptScope(process.env, id, side.database.path),
      [
        {
          type: "leaf",
          id: leafId,
          parentId: tree.leafId,
          targetId,
          appendParentId: targetId,
          timestamp: new Date(1e12).toISOString(),
        },
      ],
      {
        readBranchPath: (leaf) =>
          selectSessionTranscriptTreePathNodes(tree, leaf).map((node) => node.entry.seq),
      },
    );
  },
  remove(side: Side, id: string, detach: boolean) {
    deleteSqliteSessionStateRows(side.database, id, detach);
  },
  sweep(side: Side) {
    return deleteDetachedSessionStateUnitInTransaction(side.database, { maxRows: 3 }).hasMore;
  },
};

function transact(side: Side, run: () => void) {
  runSqliteImmediateTransactionSync(side.database.db, run);
}

function rebuildInBackground(side: Side, id: string, afterChunk: (stage: string) => void) {
  const { db } = side.database;
  const plan = prepareSessionTranscriptProjection(db, id);
  if (!plan) {
    return;
  }
  const { activeRows, ftsRows, ...metadata } = plan;
  const search = [...ftsRows];
  const claimId = -7;
  let stage = "claim";
  const write = (run: () => unknown) => {
    transact(side, run);
    afterChunk(stage);
  };
  write(() => claimPreparedSessionTranscriptProjectionInTransaction(db, metadata, claimId));
  stage = "delete";
  for (;;) {
    let chunk = { hasMore: false };
    write(() => {
      chunk = deletePreparedSessionTranscriptProjectionChunkInTransaction(db, {
        claimId,
        maxRowsPerTable: 3,
        sessionId: id,
      });
    });
    if (!chunk.hasMore) {
      break;
    }
  }
  stage = "append";
  for (let start = 0; start < activeRows.length; start += 3) {
    write(() =>
      appendPreparedSessionTranscriptProjectionChunkInTransaction(db, {
        claimId,
        sessionId: id,
        activeRows: activeRows.slice(start, start + 3),
      }),
    );
  }
  for (let start = 0; start < search.length; start += 3) {
    write(() =>
      appendPreparedSessionTranscriptProjectionChunkInTransaction(db, {
        claimId,
        sessionId: id,
        ftsRows: search.slice(start, start + 3),
      }),
    );
  }
  write(() => {
    expect(finalizePreparedSessionTranscriptProjectionInTransaction(db, metadata, claimId)).toBe(
      true,
    );
  });
}

async function compareHistories(
  withTranscriptDatabase: WithTranscriptDatabase,
  seed: number,
  counts: Record<string, number>,
) {
  await withTranscriptDatabase("root", async ({ database, scope }) => {
    const copied: Side = {
      database: openOpenClawAgentDatabase({
        agentId: "main",
        env: scope.env,
        path: path.join(path.dirname(database.path), "copied.sqlite"),
      }),
      shared: false,
    };
    const shared: Side = { database, shared: true };
    const sides = [copied, shared];
    const next = random(seed);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
    let counter = 0;
    const fresh = () => "e" + String(++counter);
    const sessions = ["root"];
    const log: string[] = [];
    const turn = (parentId: string | null) => {
      const [question, answer] = [fresh(), fresh()];
      return [
        messageEvent(question, parentId, {
          role: "user",
          content: "ask " + question,
          idempotencyKey: "key-" + question,
        }),
        messageEvent(answer, question, {
          role: "assistant",
          content: [{ type: "text", text: "reply " + answer }],
          stopReason: "stop",
        }),
      ];
    };
    const leaf = (id: string) =>
      scanSessionTranscriptTree(
        readEvents(copied, id)
          .filter((row) => row.seq > 0)
          .map((row) => row.event),
      ).appendParentId;
    const run = (name: string, step: (side: Side) => void) => {
      log.push(name);
      counts[name.split(" ")[0]!] = (counts[name.split(" ")[0]!] ?? 0) + 1;
      const refusals = sides.map((side) => {
        try {
          transact(side, () => step(side));
          return undefined;
        } catch (error) {
          return String(error);
        }
      });
      expect(refusals[1], log.slice(-6).join(", ")).toBe(refusals[0]);
      if (refusals[0]) {
        counts.refused = (counts.refused ?? 0) + 1;
      }
    };
    const cursors = new Map<string, [Cursors, Cursors]>();
    const checkReaders = (id: string) => {
      const [wantedCursors, actualCursors] = cursors.get(id) ?? [{}, {}];
      cursors.set(id, [wantedCursors, actualCursors]);
      const wanted = followHistory(copied, id, wantedCursors);
      const actual = followHistory(shared, id, actualCursors);
      const context = "seed " + seed + ": " + log.slice(-6).join(", ") + " @" + id;
      for (const page of [...wanted.visible, ...wanted.raw]) {
        const { kind, reason } = page as { kind?: string; reason?: string };
        const name = "read:" + (reason ?? kind ?? "error");
        counts[name] = (counts[name] ?? 0) + 1;
      }
      expect(actual, context).toEqual(wanted);
      expect(replayHistory(shared, id), context).toEqual(replayHistory(copied, id));
      expect(readContexts(shared, id), context).toEqual(readContexts(copied, id));
    };
    const check = () => {
      for (const id of sessions) {
        if (next() < 0.5) {
          checkReaders(id);
        }
        const [actual, wanted] = [logical(shared, id), logical(copied, id)];
        const cached = new Map(wanted.facts.map((row) => [(row as { seq: number }).seq, row]));
        const facts = actual.facts.filter((row) => cached.has((row as { seq: number }).seq));
        const known = new Set(facts.map((row) => (row as { seq: number }).seq));
        const same = {
          ...actual,
          facts,
        };
        const expected = {
          ...wanted,
          facts: wanted.facts.filter((row) => known.has((row as { seq: number }).seq)),
        };
        const parts = Object.keys(same).filter(
          (key) =>
            JSON.stringify(same[key as keyof typeof same]) !==
            JSON.stringify(expected[key as keyof typeof same]),
        );
        expect(parts, "seed " + seed + ": " + log.slice(-6).join(", ") + " @" + id).toEqual([]);
      }
    };
    run("start root", (side) =>
      steps.append(side, "root", [{ type: "session", version: 3, id: "root" }]),
    );
    for (let i = 0; i < 4; i++) {
      const events = turn(leaf("root"));
      run("turn root", (side) => steps.append(side, "root", events));
    }
    check();
    for (let step = 0; step < 24; step++) {
      const id = pick(sessions);
      const events = readEvents(copied, id);
      const messages = events.filter((row) => row.event.type === "message");
      const roll = next();
      if (roll < 0.2) {
        const added = turn(leaf(id));
        run("turn " + id, (side) => steps.append(side, id, added));
      } else if (roll < 0.24) {
        const keyed = messages.filter((row) =>
          Object.hasOwn(row.event.message as object, "idempotencyKey"),
        );
        if (!keyed.length) {
          continue;
        }
        const { idempotencyKey } = pick(keyed).event.message as { idempotencyKey: string };
        const event = messageEvent(fresh(), leaf(id), {
          role: "user",
          content: "retry " + idempotencyKey,
          idempotencyKey,
        });
        run("retry " + id, (side) => steps.retry(side, id, event));
      } else if (roll < 0.27) {
        run("backfill " + id, (side) => steps.backfill(side, id));
      } else if (roll < 0.45) {
        const linear =
          events.length > 2 &&
          events.every((row) => row.event.type !== "leaf") &&
          !sessionTranscriptIndexNeedsReconcile(copied.database.db, id);
        if (!linear || sessions.length >= 6) {
          continue;
        }
        const child = "fork" + String(++counter);
        const header = { type: "session", version: 3, id: child };
        const inherited = events.slice(1).map((row) => row.event);
        log.push("fork " + id + "->" + child);
        counts.fork = (counts.fork ?? 0) + 1;
        transact(copied, () => {
          steps.append(copied, child, [header, ...inherited]);
          const { db } = copied.database;
          db.prepare(
            "UPDATE transcript_event_identities SET message_idempotency_key = NULL WHERE session_id = ?",
          ).run(child);
          db.prepare(
            "UPDATE transcript_event_identities AS i SET message_idempotency_key = (SELECT p.message_idempotency_key FROM transcript_event_identities AS p WHERE p.session_id = ? AND p.seq = i.seq) WHERE i.session_id = ?",
          ).run(id, child);
        });
        appendSharedFork(
          database,
          id,
          transcriptScope(scope.env, child, database.path),
          header,
          events.length - 1,
        );
        sessions.push(child);
      } else if (roll < 0.56 && messages.length) {
        const { seq } = pick(messages);
        const text = "edited " + String(++counter);
        run("text " + id + "#" + seq, (side) =>
          steps.rewrite(side, id, seq, (event) => {
            const message = event.message as { role: string; content: unknown };
            message.content = message.role === "user" ? text : [{ type: "text", text }];
          }),
        );
      } else if (roll < 0.64 && messages.length) {
        const { seq } = pick(messages);
        run("metadata " + id + "#" + seq, (side) =>
          steps.rewrite(side, id, seq, (event) => {
            Object.assign(event.message as object, { __openclaw: { note: seq } });
          }),
        );
      } else if (roll < 0.78 && messages.length > 2) {
        const target = String(pick(messages).event.id);
        const control = fresh();
        run("rewind " + id + "->" + target, (side) => steps.rewind(side, id, target, control));
      } else if (roll < 0.84 && events.length > 3 && !events.some((r) => r.event.type === "leaf")) {
        const keep = 1 + Math.floor(next() * (events.length - 1));
        const tail = turn(keep > 1 ? String(events[keep - 1]!.event.id) : null);
        run("suffix " + id + "@" + keep, (side) => steps.suffix(side, id, keep, tail));
      } else if (roll < 0.88) {
        const all = [events[0]!.event, ...turn(null)];
        run("replace " + id, (side) => steps.replace(side, id, all));
      } else if (roll < 0.94 && sessions.length > 1) {
        const detach = next() < 0.5;
        run((detach ? "detach " : "delete ") + id, (side) => steps.remove(side, id, detach));
        sessions.splice(sessions.indexOf(id), 1);
      } else {
        log.push("rebuild " + id);
        counts.rebuild = (counts.rebuild ?? 0) + 1;
        const others = sessions.filter((other) => other !== id);
        for (const side of sides) {
          const before = others.map((other) => logical(side, other));
          rebuildInBackground(side, id, (stage) => {
            const changed = others.flatMap((other, index) => {
              const now = logical(side, other);
              return Object.keys(now)
                .filter(
                  (key) =>
                    JSON.stringify(now[key as keyof typeof now]) !==
                    JSON.stringify(before[index]![key as keyof typeof now]),
                )
                .map((key) => other + " " + key);
            });
            expect(
              changed,
              "seed " +
                seed +
                " " +
                stage +
                " shared=" +
                side.shared +
                ": " +
                log.slice(-5).join(", "),
            ).toEqual([]);
          });
        }
      }
      for (const side of sides) {
        transact(side, () => steps.sweep(side));
      }
      check();
      if (!isPostgresSqlConnection(database.db)) {
        expect(database.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      }
    }
    for (const side of sides) {
      let more = true;
      while (more) {
        more = runSqliteImmediateTransactionSync(side.database.db, () => steps.sweep(side));
      }
      const kept = side.database.db
        .prepare("SELECT DISTINCT session_id FROM transcript_events ORDER BY session_id")
        .all()
        .map((row) => row.session_id);
      expect(kept).toEqual(sessions.toSorted());
    }
    check();
  });
}

export async function compareSharedHistories(
  withTranscriptDatabase: WithTranscriptDatabase,
  seeds: number,
): Promise<void> {
  const counts: Record<string, number> = {};
  const failures: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    try {
      await compareHistories(withTranscriptDatabase, seed, counts);
    } catch (error) {
      failures.push(String(error instanceof Error ? error.message : error).slice(0, 420));
    }
  }
  console.info("[shared-history] " + JSON.stringify({ counts, failed: failures.length }));
  for (const failure of failures.slice(0, 14)) {
    console.info("[shared-history-failure] " + failure.replaceAll("\n", " "));
  }
  expect(failures).toEqual([]);
}
