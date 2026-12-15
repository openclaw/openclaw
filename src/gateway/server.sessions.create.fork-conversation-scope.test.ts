import { expect, onTestFinished, test } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import { rpcReq, writeSessionStore } from "./test-helpers.js";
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
