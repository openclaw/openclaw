import path from "node:path";
import { afterAll, assert, expect, it, vi } from "vitest";
import { buildSessionContext } from "../../../packages/agent-core/src/harness/session/session.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { loadCliSessionPromptContext } from "../../agents/cli-runner/session-history.js";
import {
  createCapturingStreamFn,
  makeGoogleModel,
  makeSessionManager,
  preparePromptCacheStream,
  type SessionCustomEntry,
} from "../../agents/embedded-agent-runner/google-prompt-cache.test-support.js";
import { sanitizeSessionHistory } from "../../agents/embedded-agent-runner/replay-history.js";
import {
  resolveSessionSystemPromptSeries,
  retainEmbeddedSessionPromptState,
} from "../../agents/embedded-agent-runner/session-prompt-state.js";
import type { SessionEntry } from "../../agents/sessions/session-manager-types.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import {
  forkSessionEntryFromParent,
  forkSessionFromParent,
} from "../../auto-reply/reply/session-fork.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sanitizeGoogleGeminiReplayHistoryAsync } from "../../plugins/provider-replay-helpers.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { upsertSessionEntryCore } from "./session-accessor.js";
import { importSqliteSessionRowsBatch } from "./session-accessor.sqlite-import.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
} from "./session-accessor.sqlite-parent-plan.js";
import {
  forkSessionEntryFromParentTarget,
  forkSessionTranscriptFromParent as forkSessionFromParentTranscript,
} from "./session-accessor.sqlite-parent-session.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-parent-fork-context-");
const timestamp = "2026-09-15T00:00:00Z";
const context = { systemPrompt: "Follow policy.", messages: [] };

type Row = Record<string, unknown>;

async function prepareParent(
  older: Row[],
  after: Row[] = [],
  compacted = true,
  within: Row[] = [],
  config: OpenClawConfig = {},
  unindexed = false,
) {
  const storePath = path.join(dirs.make(), "parent.sqlite");
  const sessionId = "parent";
  const sessionKey = "agent:main:parent";
  const scope = { agentId: "main", path: storePath };
  const say = (role: string) => ({
    type: "message",
    message: { role, content: [{ type: "text", text: role }] },
  });
  const rows: Row[] = [];
  for (const [index, row] of [
    say("user"),
    ...older,
    say("assistant"),
    say("user"),
    ...within,
    say("assistant"),
  ].entries()) {
    rows.push({ ...row, id: `e${index}`, parentId: index ? `e${index - 1}` : null, timestamp });
  }
  if (compacted) {
    const kept = rows.at(-2 - within.length)!.id;
    rows.push({
      type: "compaction",
      summary: "short",
      firstKeptEntryId: kept,
      tokensBefore: 9,
      id: "c",
      parentId: rows.at(-1)!.id,
      timestamp,
    });
  }
  rows.push({ ...say("user"), id: "last", parentId: rows.at(-1)!.id, timestamp }, ...after);
  await importSqliteSessionRowsBatch([
    {
      agentId: "main",
      storePath,
      sessionKey,
      entry: { sessionId, updatedAt: 1 },
      transcriptMtimeMs: 1,
      readTranscriptEvents(append) {
        append({ type: "session", version: 3, id: sessionId, timestamp });
        rows.forEach((row) => append(row));
      },
    },
  ]);
  const database = openOpenClawAgentDatabase(scope);
  if (unindexed) {
    database.db
      .prepare("DELETE FROM transcript_event_identities WHERE session_id = ? AND seq <= 2")
      .run(sessionId);
  }
  const planned = planSqliteParentForkSource(database, sessionId);
  assert(planned);
  const full = planned.branchEntries
    .map((event) => hydrateSqliteParentForkEvent(database, sessionId, event))
    .filter(isIndexedSessionEntry);
  const parent = {
    agentId: "main",
    parentEntry: { sessionId, updatedAt: 1 },
    parentSessionKey: sessionKey,
    storePath,
    config,
  };
  return { full, parent };
}

async function fork(...params: Parameters<typeof prepareParent>) {
  const { full, parent } = await prepareParent(...params);
  const thread = await forkSessionFromParent({ ...parent, sessionKey: "agent:main:thread" });
  assert(thread);
  return { full, recent: readEntries(thread.sessionId, parent.storePath), parent, thread };
}

function readEntries(sessionId: string, databasePath: string) {
  return loadTranscriptEventsFromDatabase(
    openOpenClawAgentDatabase({ agentId: "main", path: databasePath }),
    sessionId,
  ).filter(isIndexedSessionEntry);
}

async function forkOrdinary(parent: Awaited<ReturnType<typeof fork>>["parent"]) {
  const ordinary = await forkSessionFromParentTranscript({
    ...parent,
    sessionKey: "agent:main:ordinary",
  });
  assert(ordinary.status === "created");
  return ordinary.transcript;
}

async function forkHelper(parent: Awaited<ReturnType<typeof fork>>["parent"]) {
  const { parentEntry: _parentEntry, ...target } = parent;
  const helper = await forkSessionEntryFromParent({
    ...target,
    sessionKey: "agent:main:subagent:helper",
    fallbackEntry: { sessionId: "", updatedAt: 1 },
  });
  assert(helper.status === "forked");
  return readEntries(helper.fork.sessionId, parent.storePath);
}

async function copies(older: Row[]) {
  const result = await fork(older);
  expect(result.recent.length).toBeLessThan(result.full.length);
  return result;
}

const customEntries = (entries: SessionEntry[]): SessionCustomEntry[] =>
  entries.flatMap((entry) =>
    entry.type === "custom" ? [{ ...entry, data: entry.data as unknown }] : [],
  );

async function cacheRequests(entries: SessionCustomEntry[], model = makeGoogleModel()) {
  const fetchMock = vi.fn(async () =>
    Response.json({
      name: `cachedContents/new-${fetchMock.mock.calls.length}`,
      expireTime: new Date(4_600_000).toISOString(),
    }),
  );
  const { streamFn, getCapturedPayload } = createCapturingStreamFn();
  const wrapped = await preparePromptCacheStream({
    fetchMock,
    model,
    now: 1_000_000,
    sessionManager: makeSessionManager(entries),
    streamFn,
  });
  await wrapped!(model, context, {});
  return {
    requests: fetchMock.mock.calls.length,
    cachedContent: getCapturedPayload()?.cachedContent,
  };
}

it("keeps using every Google cache the parent created before its compaction", async () => {
  const models = [makeGoogleModel(), makeGoogleModel("gemini-2.5-flash")];
  const saved: SessionCustomEntry[] = [];
  for (const model of models) {
    await cacheRequests(saved, model);
  }
  expect(saved).toHaveLength(2);
  const { full, recent } = await copies([
    ...saved,
    { type: "custom", customType: "note", data: 1 },
  ]);
  for (const model of models) {
    expect(await cacheRequests(customEntries(full), model)).toMatchObject({ requests: 0 });
    expect(await cacheRequests(customEntries(recent), model)).toEqual(
      await cacheRequests(customEntries(full), model),
    );
  }
});

it("does not mark the Google turn order a second time", async () => {
  const { full, recent } = await copies([
    { type: "custom", customType: "google-turn-ordering-bootstrap", data: { timestamp: 1 } },
  ]);
  for (const [entries, marks] of [
    [full, 0],
    [recent, 0],
    [[], 1],
  ] as const) {
    const appendCustomEntryAsync = vi.fn(async () => "marker");
    await sanitizeGoogleGeminiReplayHistoryAsync({
      provider: "google",
      sessionId: "child",
      messages: [makeAgentAssistantMessage({ content: [{ type: "text", text: "first" }] })],
      sessionState: {
        getCustomEntries: () => customEntries([...entries]),
        appendCustomEntry: vi.fn(),
        appendCustomEntryAsync,
      },
    });
    expect(appendCustomEntryAsync).toHaveBeenCalledTimes(marks);
  }
});

const promptCheckpoint = (historyId: string, boundaryCount: number) => ({
  type: "custom",
  customType: "openclaw.system-prompt",
  data: {
    prefix: "p",
    renderedPrefix: "p",
    hash: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940",
    routeKey: "r",
    historyId,
    boundaryCount,
  },
});
const earlierCompaction = {
  type: "compaction",
  summary: "earlier",
  firstKeptEntryId: "e0",
  tokensBefore: 9,
};

it.each([
  {
    name: "restarts a system prompt saved before the last compaction",
    older: [earlierCompaction, promptCheckpoint("e1", 1)],
    within: [],
    after: [],
    restart: true,
  },
  {
    name: "restarts an earlier system prompt saved between the messages the compaction kept",
    older: [earlierCompaction],
    within: [promptCheckpoint("e1", 1)],
    after: [],
    restart: true,
  },
  {
    name: "keeps a system prompt saved after the last compaction",
    older: [earlierCompaction],
    within: [],
    after: [{ ...promptCheckpoint("c", 2), id: "prompt", parentId: "last", timestamp }],
    restart: false,
  },
])("$name", async ({ older, within, after, restart }) => {
  const { full, recent } = await fork(older, after, true, within);
  expect(recent.length).toBeLessThan(full.length);
  for (const entries of [full, recent]) {
    const historyBoundaryCount = entries.filter((entry) => entry.type === "compaction").length;
    expect(historyBoundaryCount).toBe(entries === full ? 2 : 1);
    using prompt = retainEmbeddedSessionPromptState(entries === full ? "full" : "recent");
    expect(
      resolveSessionSystemPromptSeries({
        state: prompt.state,
        routeKey: "r",
        entries,
        historyBoundaryCount,
      }),
    ).toMatchObject({ historyId: "c", restart });
    const next: SessionEntry = {
      type: "compaction",
      summary: "next",
      firstKeptEntryId: "last",
      tokensBefore: 9,
      id: "next",
      parentId: entries.at(-1)!.id,
      timestamp,
    };
    using reopened = retainEmbeddedSessionPromptState(entries === full ? "full-2" : "recent-2");
    expect(
      resolveSessionSystemPromptSeries({
        state: reopened.state,
        routeKey: "r",
        entries: [...entries, next],
        historyBoundaryCount: historyBoundaryCount + 1,
      }),
    ).toMatchObject({ historyId: "next", restart: true });
  }
});

it("shortens threads in either store and leaves other forks complete", async () => {
  const { full, recent, parent } = await copies([]);
  const { storePath } = parent;
  const targetStorePath = path.join(dirs.make(), "thread.sqlite");
  const moved = await forkSessionFromParent({
    ...parent,
    sessionKey: "agent:main:moved",
    targetStorePath,
  });
  assert(moved);
  expect(readEntries(moved.sessionId, targetStorePath)).toEqual(recent);
  const target = (key: string) => ({ canonicalKey: key, storeKeys: [key] });
  const forked = await forkSessionEntryFromParentTarget({
    storePath,
    parentTarget: target(parent.parentSessionKey),
    sessionTarget: target("agent:main:child"),
    fallbackEntry: { sessionId: "", updatedAt: 1 },
  });
  assert(forked.status === "forked");
  expect(readEntries(forked.fork.sessionId, storePath)).toEqual(full);
  const ordinary = await forkOrdinary(parent);
  expect(readEntries(ordinary.sessionId, storePath)).toEqual(full);
});

const mark = (id: string, parentId: string, targetId: string, label?: string) => ({
  type: "label",
  id,
  parentId,
  timestamp,
  targetId,
  label,
});
const branch = (id: string) => ({
  type: "message",
  id,
  parentId: "last",
  timestamp,
  message: { role: "assistant", content: [{ type: "text", text: id }] },
});

it.each<{ name: string; after: Row[]; labels: Record<string, string>; unindexed?: boolean }>([
  {
    name: "set on a deselected branch",
    after: [mark("m1", "last", "e2", "keep"), branch("b")],
    labels: { e2: "keep" },
  },
  {
    name: "set after the compaction on a message the thread leaves out",
    after: [mark("m1", "last", "e0", "old"), { ...branch("b"), parentId: "m1" }],
    labels: {},
  },
  {
    name: "set and removed on deselected branches",
    after: [mark("m1", "last", "e2", "gone"), mark("m2", "last", "e2"), branch("b")],
    labels: {},
  },
  {
    name: "set on the selected branch and removed on a deselected one",
    after: [
      branch("b"),
      mark("m1", "b", "e2", "gone"),
      mark("m2", "last", "e2"),
      { ...branch("d"), parentId: "m1" },
    ],
    labels: {},
  },
  {
    name: "removed and set again on deselected branches",
    after: [
      branch("b"),
      mark("m1", "b", "e2", "keep"),
      mark("m2", "last", "e2"),
      { ...mark("m3", "last", "e2", "keep"), timestamp: "2026-09-15T01:00:00Z" },
      { ...branch("d"), parentId: "m1" },
    ],
    labels: { e2: "keep" },
  },
  {
    name: "imported without a timestamp after a removal",
    after: [
      mark("m1", "last", "e2"),
      { ...mark("m2", "last", "e2", "keep"), timestamp: undefined },
      { ...branch("b"), parentId: "m2" },
    ],
    labels: { e2: "keep" },
  },
  {
    name: "set and followed by an invalid imported bookmark",
    after: [
      mark("m1", "last", "e2", "keep"),
      { ...mark("m2", "last", "e2"), label: null },
      { ...mark("m3", "last", "e2"), parentId: 5 },
      branch("b"),
    ],
    labels: { e2: "keep" },
  },
  {
    name: "changed on the selected branch afterwards",
    after: [mark("m1", "last", "e2", "old"), branch("b"), mark("m2", "b", "e2", "new")],
    labels: { e2: "new" },
  },
  {
    name: "set on a message that stays in the parent",
    after: [mark("m1", "last", "e0", "older"), branch("b")],
    labels: {},
  },
  {
    name: "set in a chat with unindexed rows",
    after: [mark("m1", "last", "e2", "keep"), branch("b")],
    labels: { e2: "keep" },
    unindexed: true,
  },
])("gives a thread the bookmarks of a full copy when one was $name", async (test) => {
  const { full, recent, parent } = await fork([], test.after, true, [], {}, test.unindexed);
  const copied = new Set(recent.map(({ id }) => id));
  const times = (entries: SessionEntry[]) => {
    const latest = entries.findLast(
      (entry) => entry.type === "label" && entry.targetId === "e2" && entry.label,
    );
    return latest?.timestamp;
  };
  const labels = (entries: SessionEntry[]) => {
    const current = new Map<string, string>();
    for (const entry of entries) {
      if (entry.type === "label" && copied.has(entry.targetId)) {
        if (entry.label) {
          current.set(entry.targetId, entry.label);
        } else {
          current.delete(entry.targetId);
        }
      }
    }
    return Object.fromEntries(current);
  };
  const ordinary = await forkOrdinary(parent);
  expect(copied).toContain("e2");
  expect(labels(recent)).toEqual(test.labels);
  for (const entry of recent) {
    if (entry.type === "label") {
      expect(copied).toContain(entry.targetId);
    }
  }
  const complete = readEntries(ordinary.sessionId, parent.storePath);
  expect(labels(complete)).toEqual(test.labels);
  if (test.labels.e2) {
    const parentMarks = test.after.filter((row) => row.type === "label" && row.label);
    expect(times(recent)).toBe(parentMarks.at(-1)?.timestamp);
    expect(times(complete)).toBe(times(recent));
  }
  expect(copied.has("e0")).toBe(Boolean(test.unindexed));
  expect(full.map(({ id }) => id)).toContain("e0");
});

it.each<{ name: string; after: Row[]; expected?: string }>([
  {
    name: "stored before its message",
    after: [mark("m1", "last", "late", "early"), branch("late")],
  },
  {
    name: "stored before its message without a timestamp",
    after: [{ ...mark("m1", "last", "late", "early"), timestamp: undefined }, branch("late")],
  },
  {
    name: "removed and set again without a timestamp",
    after: [
      branch("late"),
      mark("m1", "last", "late", "keep"),
      mark("m2", "last", "late"),
      { ...mark("m3", "last", "late", "keep"), timestamp: undefined },
      { ...branch("b"), parentId: "late" },
    ],
    expected: "keep",
  },
])("shows the parent's bookmark in both copies when it was $name", async ({ after, expected }) => {
  const { thread, parent } = await fork([], after);
  const ordinary = await forkOrdinary(parent);
  for (const sessionId of ["parent", thread.sessionId, ordinary.sessionId]) {
    const manager = await SessionManager.openAsync({
      agentId: "main",
      sessionId,
      sessionKey: "agent:main:reader",
      storePath: parent.storePath,
    });
    expect(manager.getLabel("late")).toBe(expected);
  }
});

it.each([
  { name: "saved twice", names: ["First name", "Last name"], expected: "Last name" },
  { name: "cleared", names: ["First name", ""], expected: "" },
  {
    name: "saved on a deselected branch",
    names: ["First name"],
    detached: "Other name",
    expected: "First name",
  },
])("gives a thread the chat name of a full copy when it was $name", async (test) => {
  const { full, recent } = await fork(
    test.names.map((name) => ({ type: "session_info", name })),
    test.detached
      ? [
          { type: "session_info", id: "n", parentId: "last", timestamp, name: test.detached },
          branch("b"),
        ]
      : [],
  );
  const names = (entries: SessionEntry[]) =>
    entries.flatMap((entry) => (entry.type === "session_info" ? [entry.name] : []));
  expect(names(full)).toEqual(test.names);
  expect(names(recent)).toEqual([test.expected]);
});

it.each([
  { name: "shortens a thread with 17 MiB of recent text", mebibytes: 17, short: true },
  { name: "copies the whole chat above 32 MiB", mebibytes: 33, short: false },
])("$name", async ({ mebibytes, short }) => {
  const text = "x".repeat(mebibytes * 1024 * 1024);
  const older = { type: "message", message: { role: "user", content: "older" } };
  const { full, recent } = await fork([older], [], true, [
    { type: "custom", customType: "note", data: { text } },
  ]);
  expect(full.some((entry) => entry.id === "e1")).toBe(true);
  expect(recent.some((entry) => entry.id === "e1")).toBe(!short);
  expect(recent.filter((entry) => entry.type === "custom")).toHaveLength(1);
});

it("copies a chat that was never compacted exactly as before", async () => {
  const { full, recent } = await fork([{ type: "custom", customType: "note", data: 1 }], [], false);
  expect(recent).toEqual(full);
});

it("keeps the start of a new branch that the parent selected for its next message", async () => {
  const { thread, parent } = await fork(
    [],
    [
      {
        type: "leaf",
        id: "l",
        parentId: "last",
        targetId: "last",
        appendParentId: null,
        timestamp,
      },
    ],
  );
  const { storePath } = parent;
  const events = loadTranscriptEventsFromDatabase(
    openOpenClawAgentDatabase({ agentId: "main", path: storePath }),
    thread.sessionId,
  );
  expect(events.at(-1)).toMatchObject({ type: "leaf", targetId: "last", appendParentId: null });
});

it("copies the whole chat for a plugin context engine", async () => {
  const plugins = { slots: { contextEngine: "history-engine" } };
  const { full, recent } = await fork([], [], true, [], { plugins });
  expect(recent).toEqual(full);
});

it("carries every custom entry a plugin saved before the compaction", async () => {
  const saved = [
    { type: "custom", customType: "example.state", data: { step: 1 } },
    { type: "custom", customType: "example.state", data: { step: 2 } },
    { type: "custom", customType: "openclaw.example", data: 3 },
  ];
  const { full, recent, parent } = await copies([
    ...saved,
    { type: "custom", customType: "openclaw.cache-ttl", data: { timestamp: 1 } },
  ]);
  const helper = await forkHelper(parent);
  expect(helper.length).toBeLessThan(full.length);
  const values = (entries: SessionEntry[]) =>
    customEntries(entries).flatMap(({ customType, data }) =>
      customType === "openclaw.cache-ttl" ? [] : [{ type: "custom", customType, data }],
    );
  expect(values(full)).toEqual(saved);
  expect(values(recent)).toEqual(saved);
  expect(values(helper)).toEqual(saved);
});

it.each([
  { name: "all 10,000 older plugin entries", count: 10_000, kept: 10_000 },
  { name: "no older plugin entries when there are 10,001", count: 10_001, kept: 0 },
  { name: "no older plugin entries above 16 MiB", bytes: 17 * 1024 * 1024, kept: 0 },
  { name: "no older plugin entries that aren't indexed", unindexed: true, kept: 0 },
])("gives a helper $name", async ({ count = 1, bytes = 1, unindexed, kept }) => {
  const saved = Array.from({ length: count }, (_, step) => ({
    type: "custom",
    customType: "example.state",
    data: { step, text: "x".repeat(bytes) },
  }));
  const store = {
    type: "custom",
    customType: "openclaw.code-mode-store",
    data: { set: { key: 1 }, delete: [], networkContent: { key: false } },
  };
  const later = { type: "custom", customType: "example.later", data: 1 };
  const uncounted = [
    { type: "custom", customType: "openclaw.cache-ttl", data: { timestamp: 1 } },
    { type: "custom", customType: "openclaw.system-prompt", data: {} },
  ];
  const { full, parent } = await prepareParent(
    [...uncounted, ...saved, ...uncounted, store],
    [{ ...later, id: "later", parentId: "last", timestamp }],
    true,
    [],
    {},
    unindexed,
  );
  openOpenClawAgentDatabase({ agentId: "main", path: parent.storePath })
    .db.prepare("DELETE FROM session_transcript_active_event_facts WHERE seq <= 4 OR seq >= ?")
    .run(count + 4);
  const helper = await forkHelper(parent);
  expect(helper.length).toBeLessThan(full.length);
  expect(customEntries(helper).map(({ customType, data }) => ({ customType, data }))).toEqual(
    [...saved.slice(0, kept), store, later].map(({ customType, data }) => ({ customType, data })),
  );
  expect(buildSessionContext(helper).messages).toEqual(buildSessionContext(full).messages);
});

it("drops reasoning from before a model switch the parent made before its compaction", async () => {
  const at = Date.parse(timestamp);
  const snapshot = (modelId: string, time: number) => ({
    type: "custom",
    customType: "model-snapshot",
    data: { timestamp: time, provider: "openai", modelApi: "openai-responses", modelId },
  });
  const reasoning = {
    type: "message",
    message: makeAgentAssistantMessage({
      api: "openai-responses",
      provider: "openai",
      model: "model-a",
      timestamp: at,
      content: [
        {
          type: "thinking",
          thinking: "old reasoning",
          thinkingSignature: JSON.stringify({ id: "rs_old", type: "reasoning" }),
        },
        { type: "text", text: "answer" },
      ],
    }),
  };
  const switched = { ...snapshot("model-b", at + 1), id: "switch", parentId: "last", timestamp };
  const { full, recent, parent } = await fork([snapshot("model-a", at - 1)], [switched], true, [
    reasoning,
  ]);
  expect(recent.length).toBeLessThan(full.length);
  const replay = async (entries: SessionEntry[]) => {
    const messages = buildSessionContext(entries).messages;
    expect(JSON.stringify(messages)).toContain("rs_old");
    return JSON.stringify(
      await sanitizeSessionHistory({
        messages,
        provider: "openai",
        modelApi: "openai-responses",
        modelId: "model-b",
        sessionManager: SessionManager.fromEntries(entries),
        sessionId: "child",
      }),
    );
  };
  const expected = await replay(full);
  expect(expected).not.toContain("rs_old");
  expect(await replay(recent)).toBe(expected);
  expect(await replay(await forkHelper(parent))).toBe(expected);
});

it("gives a CLI thread the same history as a full copy", async () => {
  const { parent, thread } = await copies([]);
  const { storePath } = parent;
  const ordinary = await forkOrdinary(parent);
  const load = async (sessionId: string, name: string) => {
    const target = { agentId: "main", sessionId, sessionKey: `agent:main:${name}`, storePath };
    const sessionEntry = { sessionId, updatedAt: 1 };
    await upsertSessionEntryCore(target, sessionEntry);
    const admission = prepareSystemAgentRunAdmission({}, `cli-${name}`, "main", "test");
    try {
      const history = await loadCliSessionPromptContext({
        sessionTarget: target,
        sessionId,
        sessionKey: target.sessionKey,
        sessionEntry,
        admittedRunContext: await admission.admit("embedded"),
        runId: "run",
        provider: "claude-cli",
        allowRawTranscriptReseed: true,
        rawTranscriptReseedReason: "missing-transcript",
      });
      return { ...history, transcriptCursor: history.transcriptCursor?.entryId };
    } finally {
      admission.close();
    }
  };
  const short = await load(thread.sessionId, "thread");
  expect(short.reseedMessages).not.toEqual([]);
  expect(short).toEqual(await load(ordinary.sessionId, "ordinary"));
});
