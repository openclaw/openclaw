import { assert, expect, it } from "vitest";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  readSessionTranscriptMessageEvents,
  rewindSessionToMessage,
  switchSessionBranch,
} from "./session-accessor.js";
import { useSessionMessageCutFixtures } from "./session-accessor.sqlite-message-cut.test-support.js";
import { readSessionTranscriptModelContext } from "./session-accessor.sqlite-model-context.js";
import { readTranscriptGenerationInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { waitForSessionTranscriptIndexReconcilesInStateDir } from "./session-transcript-reconcile.js";

const { createSession } = useSessionMessageCutFixtures();

it.each([
  { reason: "idle" },
  { reason: "daily" },
  { reason: "cron-stale" },
  { reason: "reset", firstKeptEntryId: "user-1" },
  { reason: "reset", context: "preserve-tail" },
])(
  "rejects non-manual reset $reason/$firstKeptEntryId/$context without changing persisted state",
  async (boundary) => {
    const { scope, params } = await createSession();
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "automatic-reset",
      parentId: "assistant-2",
      timestamp: "2026-07-18T01:00:00.000Z",
      ...boundary,
    });
    const entry = loadSessionEntry(params);
    const events = await loadTranscriptEvents(scope);
    const request = { ...params, entryId: "automatic-reset", undoReset: true };
    expect((await rewindSessionToMessage(request)).status).not.toBe("created");
    expect(loadSessionEntry(params)).toEqual(entry);
    expect(await loadTranscriptEvents(scope)).toEqual(events);
  },
);

it("undoes the latest reset through the worker while preserving later messages as a branch", async () => {
  const { scope, params } = await createSession();
  await appendTranscriptEvent(scope, {
    type: "compaction",
    id: "pre-reset-compaction",
    parentId: "assistant-2",
    timestamp: "2026-07-18T00:59:00.000Z",
    firstKeptEntryId: "user-1",
    summary: "pre-reset summary",
    tokensBefore: 10,
  });
  const previous = readSessionTranscriptMessageEvents(scope);
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "reset-1",
    parentId: "pre-reset-compaction",
    reason: "reset",
    timestamp: "2026-07-18T01:00:00.000Z",
  });
  await appendTranscriptMessage(scope, {
    eventId: "later-user",
    parentId: "reset-1",
    now: Date.parse("2026-07-18T01:00:01.000Z"),
    message: { role: "user", content: "after reset" },
  });
  expect(readSessionTranscriptMessageEvents(scope)).toHaveLength(1);

  const before = await loadTranscriptEvents(scope);
  const beforeEntry = loadSessionEntry(params);
  const generation = () =>
    readTranscriptGenerationInTransaction(openOpenClawAgentDatabase(params), scope.sessionId);
  const beforeGeneration = generation();
  const undo = { ...params, entryId: "reset-1", undoReset: true };
  const result = await rewindSessionToMessage(undo);
  assert(result.status === "created");
  const restored = scope;
  expect(readSessionTranscriptMessageEvents(restored)).toEqual(previous);
  const context = readSessionTranscriptModelContext(restored);
  expect(JSON.stringify(context.events)).toContain("first prompt");
  expect(JSON.stringify(context.events)).not.toContain("after reset");
  expect(await loadTranscriptEvents(restored)).toEqual([
    ...before,
    expect.objectContaining({
      type: "leaf",
      targetId: "pre-reset-compaction",
      undoResetId: "reset-1",
      billsDisplaced: true,
    }),
  ]);
  expect(result.entry.sessionId).toBe(scope.sessionId);
  expect(result.entry.lifecycleRevision).not.toBe(beforeEntry?.lifecycleRevision);
  expect(beforeGeneration).toBeTruthy();
  expect(generation()).not.toBe(beforeGeneration);
  expect(result.entry.compactionCount).toBe(1);
  expect(result.entry.agentHarnessId).toBeUndefined();
  expect(result.entry.cliSessionIds).toBeUndefined();
  expect(result.editorText).toBeUndefined();
  expect(result.editorAttachments).toBeUndefined();
  expect(result.editorMediaRefs).toBeUndefined();
  expect(loadSessionEntry(params)?.sessionId).toBe(scope.sessionId);

  await appendTranscriptMessage(restored, {
    eventId: "restored-user",
    parentId: "pre-reset-compaction",
    message: { role: "user", content: "restored branch" },
  });
  const switched = await switchSessionBranch({ ...params, leafEntryId: "later-user" });
  assert(switched.status === "created");
  expect(switched.entry.sessionId).toBe(scope.sessionId);
  expect(switched.entry.compactionCount).toBe(0);
  expect(readSessionTranscriptMessageEvents(scope)).toHaveLength(1);
  const back = await switchSessionBranch({ ...params, leafEntryId: "restored-user" });
  assert(back.status === "created");
  expect(back.entry.sessionId).toBe(scope.sessionId);
  expect(back.entry.compactionCount).toBe(1);
  const backScope = scope;
  expect((await loadTranscriptEvents(backScope)).at(-1)).toMatchObject({
    type: "leaf",
    targetId: "restored-user",
    undoResetId: "reset-1",
  });
  expect(readSessionTranscriptMessageEvents(backScope)).toEqual([
    ...previous,
    expect.objectContaining({ event: expect.objectContaining({ id: "restored-user" }) }),
  ]);
  expect(JSON.stringify(readSessionTranscriptModelContext(backScope).events)).not.toContain(
    "after reset",
  );
});

it("undoes repeated resets one at a time and rejects stale or empty-history targets without mutation", async () => {
  const { scope, params } = await createSession();
  const previous = readSessionTranscriptMessageEvents(scope);
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "reset-1",
    parentId: "assistant-2",
    reason: "new",
    timestamp: "2026-07-18T01:00:00.000Z",
  });
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "reset-2",
    parentId: "reset-1",
    reason: "new",
    timestamp: "2026-07-18T01:00:01.000Z",
  });
  const stale = { ...params, entryId: "reset-1", undoReset: true };
  expect((await rewindSessionToMessage(stale)).status).not.toBe("created");
  expect(loadSessionEntry(params)?.sessionId).toBe(scope.sessionId);

  const latest = { ...params, entryId: "reset-2", undoReset: true };
  const first = await rewindSessionToMessage(latest);
  assert(first.status === "created");
  expect(
    readSessionTranscriptMessageEvents({ ...scope, sessionId: first.entry.sessionId }),
  ).toEqual([]);
  expect((await rewindSessionToMessage(latest)).status).not.toBe("created");
  const second = await rewindSessionToMessage(stale);
  assert(second.status === "created");
  expect(
    readSessionTranscriptMessageEvents({ ...scope, sessionId: second.entry.sessionId }),
  ).toEqual(previous);
  expect((await rewindSessionToMessage(stale)).status).not.toBe("created");

  const current = { ...scope, sessionId: second.entry.sessionId };
  await appendTranscriptEvent(current, {
    type: "reset",
    id: "empty-reset",
    parentId: null,
    reason: "new",
    timestamp: "2026-07-18T01:00:02.000Z",
  });
  const empty = { ...params, entryId: "empty-reset", undoReset: true };
  expect((await rewindSessionToMessage(empty)).status).not.toBe("created");
  expect(loadSessionEntry(params)?.sessionId).toBe(second.entry.sessionId);
});

it("does not grant branch selection from an ignored older-reset marker", async () => {
  const { scope, params } = await createSession();
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "reset-1",
    parentId: "assistant-2",
    reason: "reset",
    context: "clear",
  });
  await appendTranscriptMessage(scope, {
    eventId: "after-first",
    parentId: "reset-1",
    message: { role: "user", content: "after first reset" },
  });
  await appendTranscriptEvent(scope, {
    type: "reset",
    id: "reset-2",
    parentId: "after-first",
    reason: "reset",
    context: "clear",
  });
  const undone = await rewindSessionToMessage({ ...params, entryId: "reset-2", undoReset: true });
  assert(undone.status === "created");
  const restored = { ...scope, sessionId: undone.entry.sessionId };
  await waitForSessionTranscriptIndexReconcilesInStateDir(params.env.OPENCLAW_STATE_DIR);
  const before = readSessionTranscriptMessageEvents(restored);
  await appendTranscriptEvent(restored, {
    type: "leaf",
    id: "ignored-reset-1",
    parentId: "after-first",
    targetId: "off-path-user",
    undoResetId: "reset-1",
  });
  await waitForSessionTranscriptIndexReconcilesInStateDir(params.env.OPENCLAW_STATE_DIR);
  expect(readSessionTranscriptMessageEvents(restored)).toEqual(before);
  const events = await loadTranscriptEvents(restored);
  const switched = await switchSessionBranch({ ...params, leafEntryId: "off-path-user" });
  expect(switched.status).toBe("not-branch-tip");
  expect(await loadTranscriptEvents(restored)).toEqual(events);
  expect(readSessionTranscriptMessageEvents(restored)).toEqual(before);
  expect(JSON.stringify(readSessionTranscriptModelContext(restored).events)).not.toContain(
    "first prompt",
  );
});
