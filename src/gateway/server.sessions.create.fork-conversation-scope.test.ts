import { expect, onTestFinished, test } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { resolveRequesterToolPolicies } from "../agents/requester-tool-policy.js";
import { withPreparedSessionCapabilityRead } from "../agents/subagents/spawn/subagent-session-store.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  resolveSessionTranscriptDatabasePath,
} from "../config/sessions/session-accessor.js";
import {
  getSessionEntryAsync,
  prepareSessionEntryPatch,
} from "../plugin-sdk/session-store-runtime.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import { rpcReq, testState, writeSessionStore } from "./test-helpers.js";
import { seedSessionTranscript, sessionStoreEntry } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

test("a fork records its room once; forks of that fork and resets keep it", async () => {
  const { storePath } = await createSessionStoreDir();
  const room = "agent:main:telegram:group:-100123:topic:7";
  const parents = [
    [room, "room-session"],
    ["agent:main:main", "main-session"],
  ] as const;
  await writeSessionStore({
    entries: Object.fromEntries(parents.map(([key, id]) => [key, sessionStoreEntry(id)])),
  });
  for (const [sessionKey, sessionId] of parents) {
    await seedSessionTranscript({
      agentId: "main",
      sessionId,
      sessionKey,
      storePath,
      messages: [{ role: "user", content: "hello" }],
    });
  }
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  const fork = async (parentSessionKey: string, key: string) => {
    const created = await rpcReq(ws, "sessions.create", {
      agentId: "main",
      parentSessionKey,
      fork: true,
      key,
    });
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    // The recorded room stays internal: responses carry only the fork lineage.
    expect(
      (created.payload as { entry?: { forkSource?: object } }).entry?.forkSource,
    ).not.toHaveProperty("conversationScope");
    return loadSessionEntry({ sessionKey: key, storePath })?.forkSource?.conversationScope;
  };
  const scope = { channel: "telegram", kind: "group", id: "-100123:topic:7" };

  expect(await fork(room, "agent:main:dashboard:room-fork")).toEqual(scope);
  expect(await fork("agent:main:dashboard:room-fork", "agent:main:dashboard:fork-of-fork")).toEqual(
    scope,
  );
  expect(await fork(room, "agent:main:project:weekly")).toEqual(scope);
  expect(await fork("agent:main:main", "agent:main:dashboard:main-fork")).toBeUndefined();

  const reset = await rpcReq(ws, "sessions.reset", { key: "agent:main:dashboard:room-fork" });
  expect(reset.ok, JSON.stringify(reset.error)).toBe(true);
  expect(
    loadSessionEntry({ sessionKey: "agent:main:dashboard:room-fork", storePath })?.forkSource
      ?.conversationScope,
  ).toEqual(scope);
});

test("Fork from here records the room, so a job owned by that fork keeps the room's tool policy", async () => {
  const { storePath } = await createSessionStoreDir();
  const room = "agent:main:telegram:group:dev";
  await writeSessionStore({ entries: { [room]: sessionStoreEntry("room-session") } });
  await appendTranscriptMessage(
    { agentId: "main", sessionKey: room, sessionId: "room-session", storePath },
    { eventId: "user-entry", parentId: null, message: { role: "user", content: "Fork here." } },
  );
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));

  const forked = await rpcReq<{ sessionKey: string }>(ws, "sessions.fork", {
    sessionKey: room,
    entryId: "user-entry",
  });
  expect(forked.ok, JSON.stringify(forked.error)).toBe(true);
  const forkKey = forked.payload!.sessionKey;
  const scope = { channel: "telegram", kind: "group", id: "dev" };
  expect(loadSessionEntry({ sessionKey: forkKey, storePath })?.forkSource).toMatchObject({
    sessionKey: room,
    entryId: "user-entry",
    conversationScope: scope,
  });

  const scheduled = await withPreparedSessionCapabilityRead(() =>
    resolveRequesterToolPolicies({
      config: {
        session: { store: storePath },
        channels: { telegram: { groups: { dev: { tools: { deny: ["exec"] } } } } },
      },
      agentId: "main",
      sessionKey: "agent:main:cron:job",
      groupPolicySessionKey: forkKey,
      senderPolicyMode: "never",
    }),
  );
  expect(scheduled.groupPolicy).toEqual({ deny: ["exec"] });

  // Plugins read the lineage without the room, and replacing the entry with that read keeps it.
  const pluginEntry = await getSessionEntryAsync({ storePath, sessionKey: forkKey });
  expect(pluginEntry?.forkSource).toEqual({
    sessionKey: room,
    sessionId: "room-session",
    entryId: "user-entry",
  });
  await prepareSessionEntryPatch({
    storePath,
    sessionKey: forkKey,
    replaceEntry: true,
    prepare: (entry) => ({ ...entry, label: "renamed" }),
  });
  const replaced = loadSessionEntry({ sessionKey: forkKey, storePath });
  expect(replaced?.label).toBe("renamed");
  expect(replaced?.forkSource?.conversationScope).toEqual(scope);
});

test("a whole-chat fork shares its parent when only the setting selects V2 storage", async () => {
  testState.sessionConfig = { transcriptStorage: "v2" };
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  onTestFinished(() => closeGatewayTestWebSocket(ws));
  const parentKey = "agent:main:dashboard:shared-parent";
  const created = await rpcReq<{ sessionId: string }>(ws, "sessions.create", {
    agentId: "main",
    key: parentKey,
  });
  expect(created.ok, JSON.stringify(created.error)).toBe(true);
  const parent = { agentId: "main", sessionKey: parentKey, storePath };
  const parentId = loadSessionEntry(parent)!.sessionId;
  for (const role of ["user", "assistant"]) {
    await appendTranscriptMessage(
      { ...parent, sessionId: parentId },
      { message: { role, content: role + " text" } },
    );
  }
  const forkKey = "agent:main:dashboard:shared-child";
  const forked = await rpcReq(ws, "sessions.create", {
    agentId: "main",
    parentSessionKey: parentKey,
    fork: true,
    key: forkKey,
  });
  expect(forked.ok, JSON.stringify(forked.error)).toBe(true);
  const childId = loadSessionEntry({ sessionKey: forkKey, storePath })!.sessionId;
  const { db } = openOpenClawAgentDatabase({
    agentId: "main",
    path: resolveSessionTranscriptDatabasePath({ ...parent, sessionId: parentId }),
  });
  expect(
    db.prepare("SELECT owner_id FROM transcript_v2_ranges WHERE session_id = ?").all(childId),
  ).toEqual([{ owner_id: parentId }]);
});
