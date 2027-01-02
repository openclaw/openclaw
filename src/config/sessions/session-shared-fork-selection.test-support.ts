import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  buildForkedChildTranscriptEvents,
  resolveParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSharedForkPath, type SharedForkPath } from "./session-fork-path.js";
import { prepareSharedSessionFork } from "./session-shared-fork-plan.js";
import {
  transcriptScope,
  type WithTranscriptDatabase,
} from "./session-transcript-fixture.test-support.js";
import { reconcileSessionTranscriptIndexInTransaction } from "./session-transcript-index.js";
import { messageEvent } from "./transcript-message.test-support.js";

function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function history(sessionId: string, seed: number): TranscriptEvent[] {
  const next = random(seed);
  const events: TranscriptEvent[] = [{ type: "session", version: 3, id: sessionId }];
  const ids: string[] = [];
  let tip: string | null = null;
  const parent = () =>
    next() < 0.01 && ids.length > 3 ? ids[Math.floor(next() * ids.length)]! : tip;
  const push = (event: Record<string, unknown>) => {
    const id = "event-" + String(ids.length);
    events.push({
      timestamp: new Date(1e12 + ids.length).toISOString(),
      ...event,
      id,
      parentId: parent(),
    });
    ids.push(id);
    tip = id;
  };
  const rewind = () => {
    const targetId = next() < 0.3 ? tip : ids[Math.floor(next() * ids.length)]!;
    push({ type: "leaf", targetId });
    ids.pop();
    ids.push("event-" + String(ids.length));
    tip = targetId;
  };
  const message = (body: Record<string, unknown>) => {
    const event = messageEvent("unused", null, body);
    push({ ...event });
  };
  const turns = Math.floor(next() * (seed % 3 ? 12 : 90));
  for (let turn = 0; turn <= turns; turn++) {
    message({ role: "user", content: "question " + "text ".repeat(Math.floor(next() * 400)) });
    if (seed % 2 === 0) {
      push({ type: "thinking_level_change", thinkingLevel: "high" });
      push({ type: "custom", customType: "openclaw.system-prompt", data: {} });
      push({
        type: "custom_message",
        customType: "openclaw.runtime-context",
        content: "context " + String(turn),
        display: false,
        ...(next() < 0.02 ? { appendMode: "side" } : {}),
      });
    }
    if (next() < 0.35) {
      const call = "call-" + String(turn);
      message({
        role: "assistant",
        content: [{ type: "toolCall", id: call, name: "read", arguments: {} }],
        stopReason: "toolUse",
      });
      if (next() < 0.8) {
        message({
          role: "toolResult",
          toolCallId: call,
          toolName: "read",
          content: [{ type: "text", text: "result" }],
          isError: false,
        });
      }
    }
    const end = next();
    if (end < 0.8) {
      message({
        role: "assistant",
        content: [{ type: "text", text: "answer " + String(turn) }],
        stopReason: end < 0.05 ? "aborted" : "stop",
      });
    }
    const extra = next();
    if (extra < 0.05) {
      push({ type: "model_change", provider: "mock", modelId: "model" });
    } else if (extra < 0.1) {
      push({
        type: "compaction",
        summary: "summary",
        firstKeptEntryId: ids[Math.floor(next() * ids.length)]!,
        tokensBefore: 10,
      });
    } else if (extra < 0.11) {
      push({ type: "label", targetId: ids[0]!, label: "saved" });
    } else if (extra < 0.12) {
      push({ type: "future_event", data: { turn } });
    } else if (seed % 5 === 0 && extra < 0.25) {
      rewind();
    }
    if (seed % 5 === 0 && next() < 0.3) {
      push({
        type: "label",
        targetId: ids[Math.floor(next() * Math.min(ids.length, 4))]!,
        ...(next() < 0.4 ? {} : { label: "saved " + String(turn) }),
      });
    }
    if (seed % 5 === 0 && next() < 0.1) {
      const before: string | null = tip;
      push({ type: "label", targetId: "event-" + String(ids.length + 1), label: "too early" });
      tip = before;
    }
  }
  return events;
}

function ownEvents(events: readonly TranscriptEvent[], stored: readonly TranscriptEvent[]) {
  const names = new Map<unknown, string>();
  const existing = new Set(stored.map((event) => (event as { id?: string }).id));
  return events.map((event) => {
    const { timestamp, message, ...rest } = event as Record<string, unknown>;
    const { timestamp: _at, ...body } = (message ?? {}) as Record<string, unknown>;
    names.set(rest.id, "own-" + String(names.size));
    const name = (id: unknown) => (existing.has(id as string) ? id : (names.get(id) ?? id));
    return {
      ...rest,
      ...(rest.type === "label" ? { timestamp } : {}),
      body,
      id: name(rest.id),
      parentId: name(rest.parentId),
      targetId: name(rest.targetId),
      appendParentId: name(rest.appendParentId),
    };
  });
}

const FULL_SEEDS = 160;

export async function compareSharedForkSelection(
  withTranscriptDatabase: WithTranscriptDatabase,
  seeds: number,
): Promise<void> {
  const accepted = {
    current: 0,
    completed: 0,
    partial: 0,
    runtimeContext: 0,
    rewound: 0,
    own: 0,
    bookmarks: 0,
    removedBookmarks: 0,
    extended: 0,
    moved: 0,
  };
  await withTranscriptDatabase("root", async ({ database, scope }) => {
    for (let seed = 1; seed <= seeds; seed++) {
      const parent = transcriptScope(scope.env, "history-" + String(seed), database.path);
      const events = history(parent.sessionId, seed);
      const half = Math.ceil(events.length / 2);
      const store = (part: readonly TranscriptEvent[]) => {
        runSqliteImmediateTransactionSync(database.db, () =>
          appendTranscriptEventsInTransaction(database, parent, part, { transcriptStorage: "v2" }),
        );
        runSqliteImmediateTransactionSync(database.db, () =>
          reconcileSessionTranscriptIndexInTransaction(database.db, parent.sessionId),
        );
        const { generation } = readTranscriptContextVersionInTransaction(
          database,
          parent.sessionId,
        );
        const active = Number(
          database.db
            .prepare(
              "SELECT count(*) AS n FROM session_transcript_active_events WHERE session_id = ?",
            )
            .get(parent.sessionId)?.n,
        );
        return { generation, ends: [Math.ceil(active / 2), active].filter((end) => end > 0) };
      };
      const path = (end: number, earlier?: SharedForkPath) =>
        readSharedForkPath(database, parent.sessionId, end, earlier);
      const before = store(events.slice(0, half));
      const earlierPaths = before.ends.flatMap((end) => path(end) ?? []);
      const after = store(events.slice(half));
      for (const earlier of after.generation === before.generation ? earlierPaths : []) {
        const seqs = (runs: SharedForkPath["runs"]) =>
          runs.flatMap((run) =>
            Array.from({ length: run.end - run.first }, (_, i) => run.first + i),
          );
        for (const end of after.ends) {
          const complete = path(end);
          expect(path(end, earlier), "seed " + String(seed)).toEqual(complete);
          if (complete) {
            const start = seqs(complete.runs).slice(0, seqs(earlier.runs).length);
            accepted[isDeepStrictEqual(start, seqs(earlier.runs)) ? "extended" : "moved"]++;
          }
        }
      }
      const stored = loadTranscriptEventsFromDatabase(database, parent.sessionId);
      for (const forkFrom of [undefined, "last-completed"] as const) {
        const input = { parentSessionFile: "parent", targetSessionId: "child", forkFrom };
        const shared = prepareSharedSessionFork(database, {
          ...input,
          sessionKey: parent.sessionKey,
          sessionId: parent.sessionId,
        });
        if (!shared) {
          continue;
        }
        const source = resolveParentForkSourceTranscript(stored, forkFrom);
        expect.assert(source);
        const complete = buildForkedChildTranscriptEvents({ ...input, source });
        const { lastSeq, runs } = shared.sharedFork.path;
        const inherited = runs.flatMap((run) => stored.slice(run.first, run.end));
        const own = complete.slice(inherited.length + 1);
        const label = "seed " + String(seed) + " " + String(forkFrom);
        expect(complete.slice(1, inherited.length + 1), label).toEqual(inherited);
        expect(ownEvents(shared.events.slice(1), stored), label).toEqual(ownEvents(own, stored));
        accepted.rewound += runs.length > 1 ? 1 : 0;
        accepted.own += own.length ? 1 : 0;
        for (const event of own as { type?: string; label?: string }[]) {
          if (event.type === "label") {
            accepted[event.label ? "bookmarks" : "removedBookmarks"]++;
          }
        }
        expect(shared.events[0]).toMatchObject({
          inheritedThrough: (complete[0] as { inheritedThrough?: string[] }).inheritedThrough,
        });
        accepted[forkFrom ? "completed" : "current"]++;
        accepted.partial += lastSeq < stored.length - 1 ? 1 : 0;
        accepted.runtimeContext += seed % 2 === 0 ? 1 : 0;
      }
    }
  });
  console.info("[shared-fork-selection] " + JSON.stringify(accepted));
  expect(accepted.current).toBeGreaterThan(Math.floor((20 * seeds) / FULL_SEEDS));
  expect(accepted.completed).toBeGreaterThan(Math.floor((40 * seeds) / FULL_SEEDS));
  expect(accepted.partial).toBeGreaterThan(Math.floor((5 * seeds) / FULL_SEEDS));
  expect(accepted.runtimeContext).toBeGreaterThan(Math.floor((40 * seeds) / FULL_SEEDS));
  expect(accepted.rewound).toBeGreaterThan(Math.floor((5 * seeds) / FULL_SEEDS));
  expect(accepted.own).toBeGreaterThan(Math.floor((5 * seeds) / FULL_SEEDS));
  expect(accepted.bookmarks).toBeGreaterThan(0);
  expect(accepted.removedBookmarks).toBeGreaterThan(0);
  expect(accepted.extended).toBeGreaterThan(0);
  expect(accepted.moved).toBeGreaterThan(0);
}
