import fs from "node:fs/promises";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { registerRuntimeConfigWriteListener } from "../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { MOLTY_IDENTITY } from "../shared/first-run-welcome.js";
import { agentsHandlers } from "./server-methods/agents.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import {
  dispatchInboundMessageMock,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { sessionStoreEntry } from "./test/server-sessions.test-helpers.js";
import * as welcomeCards from "./welcome-plugin-recommendations.js";

const { createSessionStoreDir, openClient } = setupSessionCreateTestHarness();

// This harness runs no config reloader, so acknowledge the identity write the way one would.
let stopApplyingConfig: (() => void) | undefined;
beforeEach(() => {
  stopApplyingConfig = registerRuntimeConfigWriteListener((event) => {
    getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
  });
});
afterEach(() => {
  stopApplyingConfig?.();
  testState.agentsConfig = undefined;
});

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
      payload: { sessions: [{ key: sessionKey, displayName: "🦞 Welcome to OpenClaw" }] },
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
    expect(await rpcReq(ws, "agents.list", {})).toMatchObject({
      ok: true,
      payload: { agents: [{ id: "main", name: "Molty", identity: { name: "Molty" } }] },
    });
    expect(await rpcReq(ws, "agent.identity.get", { agentId: "main" })).toMatchObject({
      ok: true,
      payload: { name: "Molty", avatar: MOLTY_IDENTITY.avatar },
    });
    expect(MOLTY_IDENTITY.avatar).toBe(
      `data:image/svg+xml;base64,${(await fs.readFile("apps/macos/Icon.icon/Assets/molty.svg")).toString("base64")}`,
    );
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    await closeGatewayTestWebSocket(ws);
  }
});

test("a name chosen during setup is kept and the welcome speaks as that agent", async () => {
  await createSessionStoreDir();
  testState.agentsConfig = { entries: { main: { name: "Ada" } } };
  const { ws } = await openClient();
  const rename = vi.spyOn(agentsHandlers, "agents.update");
  try {
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {});
    expect(created).toMatchObject({ ok: true, payload: { agentId: "main" } });
    const history = await rpcReq<{ messages: Array<{ content: Array<{ text: string }> }> }>(
      ws,
      "chat.history",
      { sessionKey: created.payload!.sessionKey },
    );
    const text = history.payload!.messages[0]!.content[0]!.text;
    expect(text).toContain("Hey, I’m Ada, your OpenClaw assistant.");
    expect(text).not.toContain("Molty");
    expect(rename).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    rename.mockRestore();
    await closeGatewayTestWebSocket(ws);
  }
});

test("matched cards persist in display history but not model content", async () => {
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const card = {
    type: "clawhub",
    kind: "plugin",
    name: "Granola",
    id: "ch_QG9wZW5jbGF3L2dyYW5vbGE",
    installed: false,
    official: true,
    loadOn: "interaction",
  } as const;
  const match = vi
    .spyOn(welcomeCards, "buildWelcomePluginRecommendations")
    .mockResolvedValue([card]);
  try {
    const sessionKey = "agent:main:dashboard:welcome";
    expect(await rpcReq(ws, "openclaw.setup.welcome", { localMacCards: true })).toMatchObject({
      ok: true,
      payload: { sessionKey },
    });
    expect(match).toHaveBeenCalledWith(expect.objectContaining({ localMacCards: true }));
    const scope = { agentId: "main", storePath, sessionKey };
    const entry = loadSessionEntry(scope);
    expect(entry).toBeDefined();
    const display = [
      {
        type: "text",
        text: expect.stringContaining("Here are a few plugins for apps on your Mac:"),
      },
      card,
      { type: "text", text: expect.stringContaining("Pick a plugin to install") },
    ];
    expect(await loadTranscriptEvents({ ...scope, sessionId: entry!.sessionId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: expect.not.stringMatching(/Granola|ch_QG9w/i) }],
            openclawDisplayContent: display,
          }),
        }),
      ]),
    );
    expect(await rpcReq(ws, "chat.history", { sessionKey })).toMatchObject({
      ok: true,
      payload: { messages: [{ role: "assistant", content: display }] },
    });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  } finally {
    match.mockRestore();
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
