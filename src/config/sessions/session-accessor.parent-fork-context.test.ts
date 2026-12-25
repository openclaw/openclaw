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
import { forkSessionFromParent } from "../../auto-reply/reply/session-fork.js";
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

async function fork(
  older: Row[],
  after: Row[] = [],
  compacted = true,
  within: Row[] = [],
  config: OpenClawConfig = {},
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
  const target = (key: string) => ({ canonicalKey: key, storeKeys: [key] });
  const forked = await forkSessionEntryFromParentTarget({
    storePath,
    parentTarget: target(sessionKey),
    sessionTarget: target("agent:main:child"),
    fallbackEntry: { sessionId: "", updatedAt: 1 },
  });
  assert(forked.status === "forked");
  const database = openOpenClawAgentDatabase(scope);
  const planned = planSqliteParentForkSource(database, sessionId);
  assert(planned);
  const full = planned.branchEntries
    .map((event) => hydrateSqliteParentForkEvent(database, sessionId, event))
    .filter(isIndexedSessionEntry);
  const entries = (childId: string, databasePath = storePath) =>
    loadTranscriptEventsFromDatabase(
      openOpenClawAgentDatabase({ agentId: "main", path: databasePath }),
      childId,
    ).filter(isIndexedSessionEntry);
  const parent = {
    agentId: "main",
    parentEntry: { sessionId, updatedAt: 1 },
    parentSessionKey: sessionKey,
    storePath,
    config,
  };
  const targetStorePath = path.join(dirs.make(), "thread.sqlite");
  const thread = await forkSessionFromParent({ ...parent, sessionKey: "agent:main:thread" });
  const moved = await forkSessionFromParent({
    ...parent,
    sessionKey: "agent:main:moved",
    targetStorePath,
  });
  const ordinary = await forkSessionFromParentTranscript({
    ...parent,
    sessionKey: "agent:main:ordinary",
  });
  assert(thread && moved && ordinary.status === "created");
  const recent = entries(thread.sessionId);
  expect(entries(forked.fork.sessionId)).toEqual(full);
  expect(entries(moved.sessionId, targetStorePath)).toEqual(recent);
  expect(entries(ordinary.transcript.sessionId)).toEqual(full);
  return { full, recent, storePath, thread, ordinary: ordinary.transcript };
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

it("copies a chat that was never compacted exactly as before", async () => {
  const { full, recent } = await fork([{ type: "custom", customType: "note", data: 1 }], [], false);
  expect(recent).toEqual(full);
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
  const { full, recent } = await copies([
    ...saved,
    { type: "custom", customType: "openclaw.cache-ttl", data: { timestamp: 1 } },
  ]);
  const values = (entries: SessionEntry[]) =>
    customEntries(entries).flatMap(({ customType, data }) =>
      customType === "openclaw.cache-ttl" ? [] : [{ type: "custom", customType, data }],
    );
  expect(values(full)).toEqual(saved);
  expect(values(recent)).toEqual(saved);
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
  const { full, recent } = await fork([snapshot("model-a", at - 1)], [switched], true, [reasoning]);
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
});

it("gives a CLI thread the same history as a full copy", async () => {
  const { storePath, thread, ordinary } = await copies([]);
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
