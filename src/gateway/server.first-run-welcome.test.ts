import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { ErrorCodes, errorShape } from "../../packages/gateway-protocol/src/index.js";
import { closeGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { finalizeAgentTools } from "../agents/agent-tools.finalize.js";
import { createHostWorkspaceEditTool } from "../agents/agent-tools.read.js";
import { createApplyPatchTool } from "../agents/apply-patch.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { prepareReplyWorkspace } from "../auto-reply/reply/reply-workspace.js";
import { registerRuntimeConfigWriteListener } from "../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import { loadSessionEntry, loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import { appendExactAssistantMessageToSessionTranscript } from "../config/sessions/transcript.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { MOLTY_IDENTITY } from "../shared/first-run-welcome.js";
import { withEnvAsync } from "../test-utils/env.js";
import * as chatSend from "./server-methods/chat-send-handler.js";
import { setupSessionCreateTestHarness } from "./server.sessions.create.test-support.js";
import { writeGatewayConfig } from "./test-helpers.config-runtime.js";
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
    const recovery = event.sourceConfig.agents?.entries?.main?.identity?.name === "Nova";
    getRuntimeConfigWriteApplication(event)
      ?.claim()
      ?.settle(recovery ? "applied-restart-required" : "applied");
  });
});
afterEach(() => {
  stopApplyingConfig?.();
  testState.agentsConfig = undefined;
});

test("fresh setup keeps bootstrap pending and saves explicit workspace renames", async ({
  signal,
}) => {
  const { dir } = await createSessionStoreDir();
  const workspace = path.join(dir, "workspace");
  const defaults = { workspace };
  await writeGatewayConfig({ agents: { defaults } });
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

    const file = identityPath;
    await fs.writeFile(file, "- Name: Molty\n- Vibe: Friendly\n");
    const notices = {
      saved: "OpenClaw saved the new name in agent settings.",
      recovery: expect.stringContaining("saved and live. Restart the Gateway to recover"),
      superseded: expect.stringContaining("couldn’t confirm"),
      managed: expect.stringContaining("settings are managed externally"),
    };
    for (const [chat, before, name, outcome] of [
      [sessionKey, "Molty", "Clawtrice", "saved"],
      ["agent:main:main", "Clawtrice", "Nova", "recovery"],
      ["agent:main:main", "Nova", "River", "superseded"],
      ["agent:main:main", "Pip  Fox", "Sage", "managed"],
    ] as const) {
      const superseded = outcome === "superseded";
      let receipt: unknown;
      gatewayReplyMock.mockImplementationOnce(async (ctx, opts) => {
        const tool = createHostWorkspaceEditTool(workspace);
        if (superseded) {
          const execute = tool.execute;
          tool.execute = async (...args) => {
            const result = await execute(...args);
            await fs.writeFile(file, "- Name: Pip Fox\n- Vibe: Friendly\n");
            return result;
          };
        }
        const [edit, patch] = finalizeAgentTools({
          tools: [tool, createApplyPatchTool({ cwd: workspace })],
          wrapBeforeToolCallHook: chat === sessionKey,
          hookContext: {
            agentId: "main",
            trigger: "user",
            workspaceDir: workspace,
            requester: { senderIsOwner: ctx.TurnGrant?.owner },
          },
        });
        assert.isDefined(edit);
        const result = await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: chat,
            operatorAuthority: opts?.operatorAuthority,
            receiptAuthority: () => signal.throwIfAborted(),
          },
          async () => {
            const rename = () =>
              edit.execute(`edit-${name}`, {
                path: name === "Nova" ? `${workspace}/./IDENTITY.md` : "IDENTITY.md",
                edits: [{ oldText: `- Name: ${before}`, newText: `- Name: ${name}` }],
              });
            if (outcome === "managed") {
              return withEnvAsync({ OPENCLAW_CONFIG_READONLY: "1" }, rename);
            }
            const edited = await rename();
            if (superseded) {
              assert.isDefined(patch);
              await patch.execute("reformat", {
                input: [
                  "*** Begin Patch",
                  "*** Delete File: IDENTITY.md",
                  "*** Add File: IDENTITY.md",
                  "+# Identity",
                  "+- Name: Pip  Fox",
                  "+- Vibe: Friendly",
                  "*** End Patch",
                ].join("\n"),
              });
            }
            return edited;
          },
        );
        receipt = result.content;
        return { text: "Done." };
      });
      const runId = `welcome-rename-${name}`;
      expect(
        await rpcReq(ws, "chat.send", {
          sessionKey: chat,
          idempotencyKey: runId,
          message: `I'd like to call you ${name}.`,
        }),
      ).toMatchObject({ ok: true });
      expect(await rpcReq(ws, "agent.wait", { runId }, signal)).toMatchObject({
        ok: true,
        payload: { status: "ok" },
      });
      const saved = await fs.readFile(file, "utf8");
      expect(saved).toContain(superseded ? "# Identity\n- Name: Pip  Fox" : `- Name: ${name}`);
      expect(saved).toContain("- Vibe: Friendly");
      expect.soft(receipt).toContainEqual({ type: "text", text: notices[outcome] });
      if (outcome === "managed") {
        expect(receipt).toContainEqual({
          type: "text",
          text: expect.stringContaining("Successfully replaced"),
        });
      }
      const expected = superseded || outcome === "managed" ? "Nova" : name;
      expect.soft(await rpcReq(ws, "agents.list", {})).toMatchObject({
        payload: { agents: [{ id: "main", name: expected, identity: { name: expected } }] },
      });
      expect.soft(await rpcReq(ws, "agent.identity.get", { agentId: "main" })).toMatchObject({
        payload: { name: expected, avatar: MOLTY_IDENTITY.avatar },
      });
    }
  } finally {
    await closeGatewayTestWebSocket(ws);
  }
});

test("an identical rename warns when a different name will load after restart", async () => {
  const { saveAgentIdentityEdit } = await import("./server-methods/agents-config-mutations.js");
  const { dir: workspace } = await createSessionStoreDir();
  const config = (name: string) => ({
    agents: { entries: { main: { workspace, identity: { name } } } },
  });
  const live = config("Slate");
  const content = "- Name: Slate";
  const edit = (saved: string, after = content) =>
    saveAgentIdentityEdit(
      live,
      { getRuntimeConfig: () => live, getAcceptedConfigSource: () => config(saved) },
      "main",
      { filePath: path.join(workspace, "IDENTITY.md"), before: content, content: after },
      vi.fn(),
    );
  expect(await edit("Iris")).toContain("Update the name there to keep it after a restart");
  expect(await edit("Slate")).toBeUndefined();
  expect(await edit("Iris", `${content}\n- Vibe: Friendly`)).toBeUndefined();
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
