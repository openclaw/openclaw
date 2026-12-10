import { expect, test } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import { dispatchInboundMessageMock, rpcReq, writeSessionStore } from "./test-helpers.js";
import { sessionStoreEntry } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

test("fresh setup saves the assistant's welcome before any user or model turn", async () => {
  await createSessionStoreDir();
  const { ws } = await openClient();
  try {
    const list = () => rpcReq(ws, "sessions.list", { excludeSystem: true, excludeCron: true });
    expect(await list()).toMatchObject({ ok: true, payload: { sessions: [] } });
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {});
    expect(created).toMatchObject({
      ok: true,
      payload: { sessionKey: "agent:main:dashboard:welcome", agentId: "main" },
    });
    const sessionKey = created.payload!.sessionKey;
    expect(sessionKey).not.toBe("agent:main:main");
    expect(await list()).toMatchObject({
      ok: true,
      payload: { sessions: [{ key: sessionKey, displayName: "Welcome to OpenClaw" }] },
    });
    expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
      ok: true,
      payload: { sessionKey: null },
    });
    expect(await rpcReq(ws, "chat.history", { sessionKey })).toMatchObject({
      ok: true,
      payload: {
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Hey, I’m Molty, your OpenClaw assistant. I can help directly or create other agents for you.\n\nYou can connect apps like Notion, Granola, and Dropbox through ClawHub. Whatever you need, just ask me to install the plugin.\n\nWhat would you like help with?",
              },
            ],
          },
        ],
      },
    });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    await closeGatewayTestWebSocket(ws);
  }
});

test.each([false, true])(
  "an existing conversation prevents the welcome (archived: %s)",
  async (archived) => {
    const { storePath } = await createSessionStoreDir();
    const key = "agent:main:dashboard:previous";
    await writeSessionStore({
      storePath,
      entries: {
        [key]: sessionStoreEntry("previous-session", {
          displayName: "Previous conversation",
          ...(archived ? { archivedAt: Date.now() } : {}),
        }),
      },
    });
    const { ws } = await openClient();
    try {
      expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
        ok: true,
        payload: { sessionKey: null },
      });
      expect(
        await rpcReq(ws, "sessions.list", { archived: "all", excludeSystem: true }),
      ).toMatchObject({
        ok: true,
        payload: {
          sessions: [{ key, sessionId: "previous-session", displayName: "Previous conversation" }],
        },
      });
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } finally {
      await closeGatewayTestWebSocket(ws);
    }
  },
);
