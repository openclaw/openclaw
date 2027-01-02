import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import {
  createAgentHarnessToolCallMessage,
  createAgentHarnessToolResultMessage,
  makeZeroUsageSnapshot,
} from "../../plugin-sdk/agent-harness-attempt-runtime.js";
import { resolveStorePath, upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import {
  rewindSessionToMessage,
  switchSessionBranch,
} from "./session-accessor.sqlite-message-cut.js";
import { memorySessionActorOwners } from "./session-actor-memory-owner.js";
import { runWithSessionActorStorage } from "./session-actor-storage-binding.js";
import { createSessionTurnHistory } from "./session-turn-history.js";

const attribution = { api: "acp", provider: "fixture", modelId: "test-model" };
const answer = (text: string, idempotencyKey: string) => ({
  role: "assistant" as const,
  api: attribution.api,
  provider: attribution.provider,
  model: attribution.modelId,
  content: [{ type: "text" as const, text }],
  stopReason: "stop" as const,
  timestamp: 1,
  usage: makeZeroUsageSnapshot(),
  idempotencyKey,
});
const toolGroup = () => [
  {
    ...createAgentHarnessToolCallMessage(attribution, { id: "t1", name: "read", arguments: {} }, 1),
    idempotencyKey: "t1:call",
  },
  {
    ...createAgentHarnessToolResultMessage(
      { id: "t1", name: "read", text: "ok", isError: false },
      2,
    ),
    idempotencyKey: "t1:result",
  },
];

let state: OpenClawTestState;
let stopListening = () => {};
const scope = {
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:session-1",
  storePath: "",
};
beforeEach(async () => {
  state = await createOpenClawTestState({ prefix: "turn-history-", applyEnv: true });
  scope.storePath = resolveStorePath(undefined, { agentId: scope.agentId });
  await upsertSessionEntry({ ...scope, entry: { sessionId: scope.sessionId, updatedAt: 1 } });
});
afterEach(async () => {
  stopListening();
  await state.cleanup();
});
const savedKeys = async () =>
  (await readVisibleSessionTranscriptMessageEntries(scope)).map((entry) => entry.idempotencyKey);

it("saves a retried turn once, in order, behind a slow user save", async () => {
  const published: unknown[] = [];
  stopListening = onInternalSessionTranscriptUpdate((update) => {
    published.push(update.assistantItemIds);
  });
  for (let run = 0; run < 2; run += 1) {
    const history = createSessionTurnHistory({ ...scope, runId: "run-1", config: {} });
    const slow = Promise.withResolvers<void>();
    const saves = [
      history.append([answer("first", "a1")], { itemIds: ["live-1"] }),
      history.user(() => slow.promise),
      history.append(toolGroup()),
      history.append([answer("second", "a2")], { itemIds: ["live-2"] }),
    ];
    await saves[0];
    expect(await savedKeys()).toEqual(run === 0 ? ["a1"] : ["a1", "t1:call", "t1:result", "a2"]);
    slow.resolve();
    await Promise.all(saves);
  }
  expect(await savedKeys()).toEqual(["a1", "t1:call", "t1:result", "a2"]);
  expect(published).toEqual([["live-1"], undefined, undefined, ["live-2"]]);
});

it("saves only what is missing in an incognito chat", async () => {
  const owner = memorySessionActorOwners.get({
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
  });
  const authority = { assertCurrent() {}, authorize() {} };
  const sessionKey = "agent:main:dashboard:incognito-turn-history";
  const actor = await owner.acquire(
    { database: owner.identity, sessionKey },
    { assertCurrent() {}, assertReadable() {} },
  );
  try {
    await actor.storage!.mutate(
      {
        type: "session.entry.create",
        input: { entry: { sessionId: "incognito", lifecycleRevision: "first", updatedAt: 1 } },
      },
      authority,
    );
    await runWithSessionActorStorage(
      { actor, authority, agentId: "main", path: owner.path },
      async () => {
        const history = createSessionTurnHistory({
          agentId: "main",
          sessionId: "incognito",
          sessionKey,
          storePath: owner.path,
          source: () => {},
        });
        const [call, result] = toolGroup();
        expect(await history.append([call!], { onlyUnsaved: true })).toHaveLength(1);
        expect(await history.append([call!, result!], { onlyUnsaved: true })).toMatchObject([
          { message: { role: "toolResult" } },
        ]);
      },
    );
  } finally {
    await actor.release();
    memorySessionActorOwners.closeDatabase(owner);
  }
});

it("rejects later saves once one failed, so no later text hides a gap", async () => {
  await createSessionTurnHistory({ ...scope, runId: "run-1" }).append([answer("first", "a1")]);
  const history = createSessionTurnHistory({ ...scope, runId: "run-1" });
  await expect(history.append([answer("changed", "a1")])).rejects.toThrow("conflicts");
  await expect(history.append([answer("later", "a2")])).rejects.toThrow("conflicts");
  expect(await savedKeys()).toEqual(["a1"]);
});

it("saves nothing once the chat belongs to another session", async () => {
  const history = createSessionTurnHistory({ ...scope, runId: "run-1" });
  await upsertSessionEntry({ ...scope, entry: { sessionId: "replaced", updatedAt: 2 } });
  await expect(history.append([answer("late", "a1")])).rejects.toThrow("Session changed");
  expect(await savedKeys()).toEqual([]);
});

it.each([
  ["locked", () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })],
  ["full", () => new SqliteWorkerError("database or disk is full", "outcome-unknown")],
])("keeps the turn when the database is %s for a while", async (_name, failure) => {
  let locked = 8;
  const history = createSessionTurnHistory({
    ...scope,
    runId: "run-1",
    signal: new AbortController().signal,
    source: () => {
      if (locked > 0) {
        locked -= 1;
        throw failure();
      }
    },
  });
  await Promise.all([history.append([answer("first", "a1")]), history.append(toolGroup())]);
  expect(await savedKeys()).toEqual(["a1", "t1:call", "t1:result"]);
});

it("keeps a message sent during the turn when the disk is full for a while", async () => {
  let full = true;
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: "one more thing", idempotencyKey: "u1" },
    target: { ...scope, sessionEntry: undefined },
    assertOriginalInputCommit: () => {
      if (full) {
        full = false;
        throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      }
    },
  });
  const history = createSessionTurnHistory({ ...scope, signal: new AbortController().signal });
  const save = vi.fn(() => recorder.persistApproved());
  await Promise.all([history.user(save), history.append([answer("reply", "a1")])]);
  expect(save).toHaveBeenCalledTimes(2);
  expect(await savedKeys()).toEqual(["u1", "a1"]);
});

it("stops waiting for a locked database once the turn is stopped", async () => {
  const turn = new AbortController();
  const history = createSessionTurnHistory({
    ...scope,
    runId: "run-1",
    signal: turn.signal,
    source: () => {
      turn.abort();
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    },
  });
  await expect(history.append([answer("first", "a1")])).rejects.toThrow("database is locked");
  expect(await savedKeys()).toEqual([]);
});

it("saves again once a refused source allows it", async () => {
  let allowed = false;
  const history = createSessionTurnHistory({
    ...scope,
    runId: "run-1",
    source: () => {
      if (!allowed) {
        throw new Error("turn is stopped");
      }
    },
  });
  const prepare = (message: ReturnType<typeof answer>) => message;
  await expect(history.append([answer("refused", "a1")])).rejects.toThrow("turn is stopped");
  await expect(history.append([answer("refused", "a1")], { prepare })).rejects.toThrow(
    "turn is stopped",
  );
  allowed = true;
  await history.append([answer("final", "a2")], { prepare });
  expect(await savedKeys()).toEqual(["a2"]);
});

it("prepares only unsaved messages and keeps saved ones as they are", async () => {
  const [call, result] = toolGroup();
  await createSessionTurnHistory(scope).append([call!, result!]);
  const saved = await readVisibleSessionTranscriptMessageEntries(scope);
  const history = createSessionTurnHistory({ ...scope, runId: "run-1" });
  const prepare = vi.fn((message: ReturnType<typeof answer>) => ({
    ...message,
    content: [{ type: "text" as const, text: "prepared" }],
  }));
  const unwanted = vi.fn(() => undefined);

  expect(await history.append(toolGroup(), { prepare: unwanted })).toMatchObject([
    { appended: false },
    { appended: false },
  ]);
  expect(unwanted).not.toHaveBeenCalled();
  expect(await readVisibleSessionTranscriptMessageEntries(scope)).toEqual(saved);

  expect(
    await history.append([answer("dropped", "a1"), answer("kept", "a2")], {
      prepare: (message) => (message.idempotencyKey === "a1" ? undefined : message),
    }),
  ).toEqual([]);
  await history.append([answer("original", "a3")], { prepare });
  expect(prepare).toHaveBeenCalledOnce();
  expect(await savedKeys()).toEqual(["t1:call", "t1:result", "a3"]);
  expect((await readVisibleSessionTranscriptMessageEntries(scope)).at(-1)?.message).toMatchObject({
    content: [{ type: "text", text: "prepared" }],
    __openclaw: { runId: "run-1" },
  });
});

it.each([
  ["worker", undefined],
  ["direct", () => {}],
])("rejects a half-saved tool group before preparing it on the %s path", async (_path, source) => {
  const [call, result] = toolGroup();
  await createSessionTurnHistory(scope).append([call!]);
  const history = createSessionTurnHistory({ ...scope, runId: "run-1", source });
  const prepare = vi.fn(() => undefined);
  await expect(history.append([call!, result!], { prepare })).rejects.toThrow(
    "not wholly inserted or replayed",
  );
  expect(prepare).not.toHaveBeenCalled();
  await expect(history.append([answer("later", "a1")])).rejects.toThrow("not wholly inserted");
  expect(await savedKeys()).toEqual(["t1:call"]);
});

it("never splits a saved tool group between two branches", async () => {
  const history = createSessionTurnHistory({ ...scope, runId: "run-1" });
  await history.append([answer("before", "a1")]);
  const group = await history.append(toolGroup());
  const entry = {
    sessionKey: scope.sessionKey,
    agentId: scope.agentId,
    storePath: scope.storePath,
  };
  for (const { messageId } of group) {
    expect(await rewindSessionToMessage({ ...entry, entryId: messageId })).toEqual({
      status: "not-user-message",
    });
  }
  expect(await switchSessionBranch({ ...entry, leafEntryId: group[0]!.messageId })).toEqual({
    status: "not-branch-tip",
  });
  expect(await savedKeys()).toEqual(["a1", "t1:call", "t1:result"]);
});

it("skips saved rows and fills gaps when only unsaved rows are wanted", async () => {
  await createSessionTurnHistory({ ...scope, runId: "run-1" }).append([answer("first", "a1")]);
  const later = createSessionTurnHistory({ ...scope, runId: "run-2" });
  const saved = await later.append([answer("changed", "a1"), answer("missing", "a2")], {
    onlyUnsaved: true,
  });
  expect(saved.map(({ appended }) => appended)).toEqual([true]);
  const messages = await readVisibleSessionTranscriptMessageEntries(scope);
  expect(messages.map(({ message }) => message)).toMatchObject([
    { content: [{ text: "first" }], __openclaw: { runId: "run-1" } },
    { content: [{ text: "missing" }], __openclaw: { runId: "run-2" } },
  ]);
});

it("saves independent messages around a dropped one and announces chosen live text again", async () => {
  const published: unknown[] = [];
  const messages = [answer("first", "a1"), answer("dropped", "a2"), answer("last", "a3")];
  const itemIds = (message: unknown) =>
    Reflect.get(Object(message), "idempotencyKey") === "a1" ? ["live-1"] : undefined;
  const prepare = vi.fn((message: ReturnType<typeof answer>) =>
    message.idempotencyKey === "a2" ? undefined : message,
  );
  const history = createSessionTurnHistory({ ...scope, source: () => {} });
  stopListening = onInternalSessionTranscriptUpdate((update) => {
    published.push([update.assistantItemIds, update.messageId]);
  });
  const saved = await history.append(messages, { itemIds, prepare, independent: true });
  const again = await history.append(messages, { itemIds, prepare, independent: true });

  expect(await savedKeys()).toEqual(["a1", "a3"]);
  expect(prepare.mock.calls.map(([{ idempotencyKey }]) => idempotencyKey)).toEqual([
    "a1",
    "a2",
    "a3",
    "a2",
  ]);
  expect(again.map(({ appended, messageId }) => [appended, messageId])).toEqual(
    saved.map(({ messageId }) => [false, messageId]),
  );
  expect(published).toEqual([
    [["live-1"], saved[0]!.messageId],
    [undefined, saved[1]!.messageId],
    [["live-1"], saved[0]!.messageId],
  ]);
});
