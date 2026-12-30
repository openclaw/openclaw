import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { prepareReplyWorkspace } from "../auto-reply/reply/reply-workspace.js";
import { registerRuntimeConfigWriteListener } from "../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { appendExactAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { MOLTY_IDENTITY } from "../shared/first-run-welcome.js";
import * as chatSend from "./server-methods/chat-send-handler.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import {
  dispatchInboundMessageMock,
  gatewayReplyMock,
  onceMessage,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { sessionStoreEntry } from "./test/server-sessions.test-helpers.js";
import * as welcomeCards from "./welcome-plugin-recommendations.js";

const { createSessionStoreDir, getHarness, openClient } = setupSessionCreateTestHarness();

// This harness runs no config reloader, so acknowledge the identity write the way one would.
let stopApplyingConfig: (() => void) | undefined;
beforeEach(async () => {
  await getHarness().server.startupSettled;
  stopApplyingConfig = registerRuntimeConfigWriteListener((event) => {
    getRuntimeConfigWriteApplication(event)?.claim()?.settle("applied");
  });
});
afterEach(() => {
  stopApplyingConfig?.();
  testState.agentConfig = undefined;
  testState.agentsConfig = undefined;
});

test("fresh setup opens a saved welcome without completing workspace bootstrap", async ({
  signal,
}) => {
  const { dir } = await createSessionStoreDir();
  const workspace = path.join(dir, "welcome-workspace");
  const defaults = { workspace };
  testState.agentConfig = defaults;
  const welcomeSessionKey = "agent:main:dashboard:welcome";
  const prepare = () =>
    prepareReplyWorkspace({
      dir: workspace,
      ensureBootstrapFiles: true,
      useFastTestBootstrap: false,
      provisioningInput: {
        cfg: { agents: { defaults } },
        agentId: "main",
        sessionKey: welcomeSessionKey,
      },
    });
  expect((await prepare()).bootstrapPending).toBe(true);
  const identityPath = path.join(workspace, "IDENTITY.md");
  const stockIdentity = await fs.readFile(identityPath, "utf8");
  const { ws } = await openClient();
  try {
    const list = () => rpcReq(ws, "sessions.list", { excludeSystem: true, excludeCron: true });
    expect(await list()).toMatchObject({ ok: true, payload: { sessions: [] } });
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {}, signal);
    expect(created).toMatchObject({
      ok: true,
      payload: { sessionKey: welcomeSessionKey, agentId: "main" },
    });
    const sessionKey = created.payload!.sessionKey;
    expect(sessionKey).not.toBe("agent:main:main");
    expect(await list()).toMatchObject({
      ok: true,
      payload: { sessions: [{ key: sessionKey, displayName: "🦞 Welcome to OpenClaw" }] },
    });
    expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
      ok: true,
      payload: { sessionKey, agentId: "main" },
    });
    expect((await list()).payload).toMatchObject({ sessions: [{ key: sessionKey }] });
    expect(await rpcReq(ws, "chat.history", { sessionKey })).toMatchObject({
      ok: true,
      payload: { messages: [] },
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
    expect((await prepare()).bootstrapPending).toBe(true);
    expect(await fs.readFile(identityPath, "utf8")).toBe(stockIdentity);
  } finally {
    await closeGatewayTestWebSocket(ws);
  }
});

test("a name chosen during setup is kept and the welcome speaks as that agent", async () => {
  await createSessionStoreDir();
  testState.agentsConfig = { entries: { main: { name: "Ada" } } };
  const { ws } = await openClient();
  try {
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {});
    expect(created).toMatchObject({ ok: true, payload: { agentId: "main" } });
    await prepareGatewayReplyRuntimeForTest();
    let prompt: string | undefined;
    let provenance: unknown;
    gatewayReplyMock.mockImplementationOnce(async (ctx) => {
      prompt = ctx.BodyForAgent ?? ctx.Body;
      provenance = ctx.InputProvenance;
      throw new Error("Model unavailable");
    });
    const sessionKey = created.payload!.sessionKey;
    const start = await rpcReq(ws, "openclaw.setup.welcome.start", { sessionKey }, 30_000);
    expect(start.ok).toBe(false);
    expect(prompt).toContain("Hey, I’m Ada, your OpenClaw agent.");
    expect(prompt).not.toContain("Molty");
    // Bootstrap routing keys on this to keep BOOTSTRAP.md out of the welcome turn.
    expect(provenance).toMatchObject({ kind: "internal_system", sourceTool: "first_run_welcome" });
    const history = await rpcReq<{ messages: Array<{ role: string }> }>(ws, "chat.history", {
      sessionKey,
    });
    expect(
      history.payload!.messages.filter(
        (message) => message.role === "assistant" || message.role === "user",
      ),
    ).toEqual([]);
    expect(await rpcReq(ws, "openclaw.setup.welcome.start", { sessionKey })).toMatchObject({
      ok: true,
      payload: { started: false },
    });
    expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
      ok: true,
      payload: { sessionKey: null },
    });
    expect(gatewayReplyMock).toHaveBeenCalledTimes(1);
  } finally {
    await closeGatewayTestWebSocket(ws);
  }
});

test.each([false, true])(
  "acknowledges welcome requests only after session admission (opt-in: %s)",
  async (offered) => {
    const { storePath } = await createSessionStoreDir();
    const sessionKey = "agent:main:dashboard:welcome";
    await writeSessionStore({
      storePath,
      entries: { [sessionKey]: sessionStoreEntry("completed-welcome") },
    });
    const { ws } = await openClient({ caps: offered ? ["long-operation-receipts-v1"] : [] });
    try {
      const method = "openclaw.setup.welcome.start";
      expect(await rpcReq(ws, method, { sessionKey: "demo" })).toMatchObject({
        ok: false,
        error: { code: ErrorCodes.FORBIDDEN },
      });
      const frames: unknown[] = [];
      const finished = onceMessage<{
        type: string;
        id: string;
        ok: boolean;
        payload?: { status?: string };
      }>(ws, (frame) => {
        if (frame.type !== "res" || frame.id !== "welcome") {
          return false;
        }
        frames.push({ ok: frame.ok, payload: frame.payload });
        return frame.payload?.status !== "accepted";
      });
      ws.send(JSON.stringify({ type: "req", id: "welcome", method, params: { sessionKey } }));
      await finished;
      expect(frames).toEqual([
        ...(offered ? [{ ok: true, payload: { status: "accepted" } }] : []),
        { ok: true, payload: { started: false } },
      ]);
    } finally {
      await closeGatewayTestWebSocket(ws);
    }
  },
);

test("a welcome turn the Gateway refuses stays saved for the next attempt", async () => {
  await createSessionStoreDir();
  const { ws } = await openClient();
  const refuse = vi
    .spyOn(chatSend, "handleTrustedInternalChatSend")
    .mockImplementationOnce(async (options) => {
      options.respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, "Gateway restarting"));
    });
  try {
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {});
    const sessionKey = created.payload!.sessionKey;
    expect(await rpcReq(ws, "openclaw.setup.welcome.start", { sessionKey })).toMatchObject({
      ok: false,
      error: { message: "Gateway restarting" },
    });
    expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
      ok: true,
      payload: { sessionKey },
    });
  } finally {
    refuse.mockRestore();
    await closeGatewayTestWebSocket(ws);
  }
});

test("an identity file authored before setup is kept", async () => {
  const { storePath } = await createSessionStoreDir();
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-welcome-identity-"));
  const identityPath = path.join(workspace, "IDENTITY.md");
  const authored = "# IDENTITY.md\n\n- **Name:** Ada\n- **Vibe:** dry\n";
  await fs.writeFile(identityPath, authored);
  testState.agentsConfig = { entries: { main: { workspace } } };
  const { ws } = await openClient();
  try {
    const created = await rpcReq<{ sessionKey: string }>(ws, "openclaw.setup.welcome", {});
    expect(created).toMatchObject({ ok: true, payload: { agentId: "main" } });
    expect(await fs.readFile(identityPath, "utf8")).toBe(authored);
    const entry = loadSessionEntry({
      agentId: "main",
      storePath,
      sessionKey: created.payload!.sessionKey,
    });
    expect(entry).toMatchObject({ pendingFirstRunWelcome: { agentName: "Ada" } });
  } finally {
    await closeGatewayTestWebSocket(ws);
    await fs.rm(workspace, { recursive: true, force: true });
  }
});

test("an avatar authored before setup survives naming the agent", async () => {
  await createSessionStoreDir();
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-welcome-identity-"));
  const identityPath = path.join(workspace, "IDENTITY.md");
  const authored = "# IDENTITY.md\n\n- **Avatar:** avatars/ada.png\n";
  await fs.writeFile(identityPath, authored);
  testState.agentsConfig = { entries: { main: { workspace } } };
  const { ws } = await openClient();
  try {
    expect(await rpcReq(ws, "openclaw.setup.welcome", {})).toMatchObject({
      ok: true,
      payload: { agentId: "main" },
    });
    expect(await fs.readFile(identityPath, "utf8")).toBe(authored);
  } finally {
    await closeGatewayTestWebSocket(ws);
    await fs.rm(workspace, { recursive: true, force: true });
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
    await prepareGatewayReplyRuntimeForTest();
    const generated =
      "Model-authored intro.\n\nI can work with a few apps already on your Mac:\n\nIf you’d rather skip installation, what would you like help with?";
    let prompt: string | undefined;
    gatewayReplyMock.mockImplementationOnce(async (ctx, replyOptions) => {
      prompt = ctx.BodyForAgent ?? ctx.Body;
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      const runId = `welcome:${entry!.sessionId}`;
      await replyOptions?.onAgentRunStart?.(runId);
      const message = makeAgentAssistantMessage({ content: [{ type: "text", text: generated }] });
      const prepared =
        replyOptions?.prepareAssistantTranscriptMessage?.(message, generated) ?? message;
      const appended = await appendExactAssistantMessageToSessionTranscript({
        ...scope,
        expectedSessionId: entry!.sessionId,
        message: prepared,
      });
      if (!appended.ok) {
        throw new Error(appended.reason);
      }
      emitAgentEvent({
        runId,
        sessionKey,
        stream: "lifecycle",
        data: { phase: "end", terminalReply: { disposition: "visible", text: generated } },
      });
      return { text: generated };
    });
    const starts = await Promise.all(
      [0, 1].map(() => rpcReq(ws, "openclaw.setup.welcome.start", { sessionKey }, 30_000)),
    );
    expect(gatewayReplyMock.mock.settledResults).toMatchObject([{ type: "fulfilled" }]);
    expect(gatewayReplyMock.mock.calls[0]?.[1]?.disableTools).toBe(true);
    expect(starts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: true, payload: { started: true } }),
        expect.objectContaining({ ok: true, payload: { started: false } }),
      ]),
    );
    expect(prompt).not.toMatch(/Granola|ch_QG9w/i);
    expect(prompt).toContain("Hey, I’m Molty, your OpenClaw agent.");
    const display = [
      {
        type: "text",
        text: expect.stringContaining("I can work with a few apps already on your Mac:"),
      },
      card,
      { type: "text", text: expect.stringContaining("If you’d rather skip installation") },
    ];
    expect(await loadTranscriptEvents({ ...scope, sessionId: entry!.sessionId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: generated }],
            openclawDisplayContent: display,
          }),
        }),
      ]),
    );
    expect(await rpcReq(ws, "chat.history", { sessionKey })).toMatchObject({
      ok: true,
      payload: { messages: [{ role: "assistant", content: display }] },
    });
    expect(gatewayReplyMock).toHaveBeenCalledTimes(1);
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
