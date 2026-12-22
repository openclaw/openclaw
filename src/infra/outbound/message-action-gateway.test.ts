import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createNoisyPngBuffer,
  createSolidPngBuffer,
} from "../../../test/helpers/image-fixtures.js";
import { jsonResult } from "../../agents/tools/common.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import type { OpenClawConfig } from "../../config/config.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { loadWebMediaRaw } from "../../media/web-media.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import {
  createGatewayActionPlugin,
  messageActionRunnerMocks as mocks,
  resetMessageActionMediaMocks,
  resetMessageActionRunnerMocks,
  runMessageAction,
  setMessageActionTestPlugin as setTestPlugin,
  readMockCallArg,
  readRecordField,
  createEnabledMessageActionConfig,
} from "./message-action-runner.test-helpers.js";

type ActionInput = Parameters<typeof runMessageAction>[0];
type GatewayAction = "send" | "react" | "poll";
function runGatewayAction(
  action: GatewayAction,
  params: Record<string, unknown>,
  input: Omit<Partial<ActionInput>, "gateway"> & {
    gateway?: Partial<NonNullable<ActionInput["gateway"]>>;
  },
) {
  return runMessageAction({
    cfg: createEnabledMessageActionConfig("gatewaychat"),
    action,
    params: { channel: "gatewaychat", ...params },
    dryRun: false,
    ...input,
    gateway: { clientName: "cli", mode: "cli", ...input.gateway },
  });
}

function registerGatewayAttachmentPlugin() {
  setTestPlugin(
    createGatewayActionPlugin({
      pluginId: "gatewaychat",
      label: "Gateway Chat",
      blurb: "Gateway attachment transport test",
      actions: ["send"],
      messaging: { targetResolver: { looksLikeId: () => true } },
      handleAction: vi.fn(),
    }),
    "gatewaychat",
  );
}

describe("runMessageAction gateway dispatch", () => {
  beforeEach(resetMessageActionRunnerMocks);
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    { name: "a denied host read", allowHostWorkspace: false },
    { name: "a registered workspace without a session grant", allowHostWorkspace: true },
  ])("checks $name before Gateway RPC", async ({ allowHostWorkspace }) => {
    await resetMessageActionMediaMocks();
    await withTempDir("gateway-denied-media-", async (tempDir) => {
      const root = await fs.realpath(tempDir);
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const workspaceDir = path.join(root, "workspace");
      const media = path.join(root, "report.txt");
      await fs.mkdir(workspaceDir);
      await fs.writeFile(media, "project report");
      if (allowHostWorkspace) {
        onTestFinished(
          registerAgentWorkspaceAccess(workspaceDir, {
            bridge: { readFile: vi.fn(), stat: vi.fn(), writeFile: vi.fn() },
            outboundMedia: { localRoots: [workspaceDir], readFile: vi.fn() },
          }),
        );
      }
      registerGatewayAttachmentPlugin();
      const send = runGatewayAction(
        "send",
        { target: "recipient", media },
        {
          workspaceDir,
          allowHostWorkspace,
          conversationReadOrigin: "direct-operator",
          gateway: { resolveAgentRuntimeIdentityToken: async () => "test-token" },
        },
      );
      await expect(send).rejects.toThrow(/not under an allowed directory/i);
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    });
  });

  it.each([
    { workspaceOnly: false, forceDocument: false, relative: false, photo: false },
    { workspaceOnly: true, forceDocument: false, relative: false, photo: false },
    { workspaceOnly: false, forceDocument: true, relative: false, photo: false },
    { workspaceOnly: true, forceDocument: false, relative: true, photo: false },
    { workspaceOnly: false, forceDocument: false, relative: false, photo: true },
    { workspaceOnly: false, forceDocument: true, relative: false, photo: true },
  ])(
    "prepares Gateway attachments: workspaceOnly=$workspaceOnly document=$forceDocument relative=$relative photo=$photo",
    async ({ workspaceOnly, forceDocument, relative, photo }) => {
      await resetMessageActionMediaMocks();
      await withTempDir("gateway-session-media-", async (tempDir) => {
        const root = await fs.realpath(tempDir);
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
        const workspace = path.join(root, "workspace");
        const project = path.join(root, "project");
        await Promise.all([workspace, project].map((dir) => fs.mkdir(dir)));
        const name = forceDocument || photo ? "scientific-figure.png" : "report.txt";
        const source = path.join(project, relative ? "output" : "", name);
        const contents = photo
          ? createNoisyPngBuffer(256, 256)
          : forceDocument
            ? createSolidPngBuffer(3000, 3, { r: 12, g: 34, b: 56 })
            : Buffer.from("project report bytes");
        await fs.mkdir(path.dirname(source), { recursive: true });
        await fs.writeFile(source, contents);
        if (relative) {
          await fs.mkdir(path.join(workspace, "output"));
          await fs.writeFile(path.join(workspace, "output", name), "wrong canonical report");
        }
        const cfg: OpenClawConfig = {
          ...createEnabledMessageActionConfig("gatewaychat"),
          agents: { entries: { main: { workspace } } },
          tools: { fs: { workspaceOnly: true } },
        };
        if (photo) {
          cfg.channels = {
            ...cfg.channels,
            gatewaychat: { enabled: true, mediaMaxMb: 100000 / (1024 * 1024) },
          };
          expect(contents.byteLength).toBeGreaterThan(100000);
        }
        registerGatewayAttachmentPlugin();
        const received: Buffer[] = [];
        mocks.callGatewayLeastPrivilege.mockImplementation(async () => {
          const request = readMockCallArg(mocks.callGatewayLeastPrivilege, "gateway call");
          const envelope = readRecordField(request, "params", "Gateway envelope");
          const params = readRecordField(envelope, "params", "Gateway send params");
          expect(params.media).not.toBe(source);
          if (typeof params.media !== "string") {
            throw new Error("Gateway attachment path missing");
          }
          // The receiving Gateway has its own configured roots, no caller-side
          // reader or full-session override. Only already-authorized bytes cross.
          const loaded = await loadWebMediaRaw(
            params.media,
            buildOutboundMediaLoadOptions({
              mediaAccess: resolveAgentScopedOutboundMediaAccess({ cfg, agentId: "main" }),
            }),
          );
          received.push(loaded.buffer);
          if (forceDocument) {
            expect(params).toMatchObject({ forceDocument: true, filename: name });
            expect(loaded.contentType).toBe("image/png");
          }
          return { ok: true, messageId: "gateway-project-report" };
        });
        const send = runGatewayAction(
          "send",
          {
            target: "recipient",
            media: relative ? path.join("output", name) : source,
            ...(forceDocument ? { forceDocument: true, filename: name } : {}),
          },
          {
            cfg,
            agentId: "main",
            workspaceDir: workspace,
            fsPolicy: { workspaceOnly, root: relative ? project : workspace },
            conversationReadOrigin: "direct-operator",
            gateway: { resolveAgentRuntimeIdentityToken: async () => "test-token" },
          },
        );
        if ((workspaceOnly && !relative) || (photo && forceDocument)) {
          await expect(send).rejects.toThrow(
            photo ? /exceeds|too large/i : /not under an allowed directory/i,
          );
          expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
          expect(received).toEqual([]);
        } else {
          await send;
          if (photo) {
            expect(received).toHaveLength(1);
            expect(received[0]!.byteLength).toBeLessThanOrEqual(100000);
          } else {
            expect(received).toEqual([contents]);
          }
          expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
        }
      });
    },
  );

  it.each(["react", "send", "poll"] as const)(
    "routes gateway-executed %s through RPC instead of local dispatch",
    async (action) => {
      const channel = action === "poll" ? "pollchat" : "gatewaychat";
      const looksLikeId = vi.fn(() => true);
      const handleAction = vi.fn(async () => jsonResult({ ok: true, local: true }));
      setTestPlugin(
        createGatewayActionPlugin({
          pluginId: channel,
          label: channel,
          blurb: "Gateway dispatch test plugin.",
          actions: [action],
          ...(action === "react"
            ? { capabilities: { chatTypes: ["direct"], reactions: true } }
            : {}),
          messaging: { targetResolver: { looksLikeId } },
          handleAction,
        }),
        channel,
      );
      const payload =
        action === "react"
          ? { ok: true, added: "✅" }
          : action === "send"
            ? { ok: true, messageId: "gw-send-1" }
            : { ok: true, pollId: "gw-poll-1" };
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ...payload });
      const resolveAgentRuntimeIdentityToken = vi.fn(async () => "agent-runtime-token");
      const agentButtons = {
        blocks: [
          {
            type: "buttons",
            buttons: [{ label: "A", action: { type: "callback", value: "pick:a" } }],
          },
        ],
      };
      const params =
        action === "react"
          ? { to: "+15551234567", chatJid: "+15551234567", messageId: "wamid.1", emoji: "✅" }
          : action === "send"
            ? { target: "user-123", message: "hello from cli", presentation: agentButtons }
            : { target: "pollchat:123", pollQuestion: "Lunch?", pollOption: ["Pizza", "Sushi"] };
      const result = await runGatewayAction(
        action,
        { channel, ...params },
        {
          cfg:
            action === "poll"
              ? ({ channels: { pollchat: { botToken: "tok" } } } as OpenClawConfig)
              : createEnabledMessageActionConfig(channel),
          ...(action === "react"
            ? {
                requesterSenderId: "trusted-user",
                sessionKey: "agent:alpha:main",
                sessionId: "session-123",
                agentId: "alpha",
                inboundEventKind: "room_event",
                toolContext: { currentChannelProvider: channel, currentMessageId: "wamid.1" },
              }
            : action === "send"
              ? {
                  conversationReadOrigin: "direct-operator",
                  sourceReplyDeliveryMode: "message_tool_only",
                  sourceReplyFinal: true,
                  toolContext: {
                    currentChannelProvider: channel,
                    currentMessagingTarget: "user-123",
                    currentMessageId: "source-message-1",
                    replyToMode: "first",
                  },
                }
              : {}),
          gateway: action === "poll" ? {} : { resolveAgentRuntimeIdentityToken },
        },
      );
      const call = readMockCallArg(mocks.callGatewayLeastPrivilege, "gateway call");
      const rpc = readRecordField(call, "params", "gateway params");
      expect(call).toMatchObject({ method: "message.action" });
      expect(rpc).toMatchObject({ channel, action, idempotencyKey: "idem-gateway-action" });
      if (action === "send") {
        expect(readRecordField(rpc, "params", "action params").presentation).toEqual(agentButtons);
      }
      expect(handleAction).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        kind: action === "react" ? "action" : action,
        channel,
        action,
        handledBy: "plugin",
        payload,
      });
      if (action === "react") {
        expect(call.agentRuntimeIdentityToken).toBe("agent-runtime-token");
        expect(resolveAgentRuntimeIdentityToken).toHaveBeenCalledOnce();
        expect(rpc).toMatchObject({
          sessionKey: "agent:alpha:main",
          sessionId: "session-123",
          agentId: "alpha",
          inboundTurnKind: "room_event",
        });
        for (const key of [
          "conversationReadOrigin",
          "requesterAccountId",
          "requesterSenderId",
          "toolContext",
        ]) {
          expect(rpc).not.toHaveProperty(key);
        }
        expect(looksLikeId).not.toHaveBeenCalled();
      } else if (action === "send") {
        expect(rpc).toMatchObject({
          conversationReadOrigin: "direct-operator",
          reply: { replyToId: "source-message-1", source: "implicit", mode: "first" },
          params: { to: "user-123", message: "hello from cli" },
        });
        expect(rpc).not.toHaveProperty("sourceReplyFinal");
        expect(resolveAgentRuntimeIdentityToken).toHaveBeenCalledWith({ sourceReplyFinal: true });
        expect(mocks.executeSendAction).not.toHaveBeenCalled();
      } else {
        expect(rpc).toMatchObject({
          params: { to: "pollchat:123", pollQuestion: "Lunch?", pollOption: ["Pizza", "Sushi"] },
        });
        expect(mocks.executePollAction).not.toHaveBeenCalled();
      }
    },
  );

  it.each([false, true])(
    "rejects inferred namespace before RPC, including deferred actions (scheduled=%s)",
    async (scheduled) => {
      const normalizeTarget = vi.fn((raw: string) => (raw.startsWith("@") ? raw : `@${raw}`));
      const listPeers = vi.fn(async () => [{ kind: "user" as const, id: "real-peer", name: "g" }]);
      const plugin = createGatewayActionPlugin({
        pluginId: "gatewaychat",
        label: "Gateway Chat",
        blurb: "Gateway namespace test plugin.",
        actions: ["edit"],
        messaging: {
          targetPrefixes: ["g"],
          normalizeTarget,
          targetResolver: { looksLikeId: () => true },
        },
        handleAction: vi.fn(async () => jsonResult({ ok: true })),
      });
      plugin.directory = { listPeers };
      plugin.actions.providerOwnedReadGates = true;
      setTestPlugin(plugin, "gatewaychat");
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      const invoke = (to: string, channel?: string, toolContext?: ActionInput["toolContext"]) =>
        runMessageAction({
          cfg: createEnabledMessageActionConfig("gatewaychat"),
          action: "edit",
          params: { channel, to, messageId: "message-1", message: "updated" },
          toolContext,
          conversationReadOrigin: "direct-operator",
          messageActionAuthorization: scheduled
            ? { scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} } }
            : undefined,
          gateway: { clientName: "cli", mode: "cli" },
        });

      await expect(invoke("g")).rejects.toMatchObject({ reasonCode: "message_target_missing" });
      expect(listPeers).not.toHaveBeenCalled();
      expect(normalizeTarget).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
      await expect(invoke("g", "gatewaychat")).resolves.toMatchObject({ payload: { ok: true } });
      await expect(invoke("@real-peer")).resolves.toMatchObject({ payload: { ok: true } });
      await expect(
        invoke("g", undefined, { currentChannelProvider: "gatewaychat" }),
      ).resolves.toMatchObject({ payload: { ok: true } });
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(3);
    },
  );

  it("makes required queue persistence bypass gateway plugin dispatch", async () => {
    setTestPlugin(
      createGatewayActionPlugin({
        pluginId: "gatewaychat",
        label: "gatewaychat",
        blurb: "Gateway dispatch test plugin.",
        actions: ["send"],
        messaging: { targetResolver: { looksLikeId: () => true } },
        handleAction: async () => jsonResult({ ok: true, local: true }),
      }),
      "gatewaychat",
    );
    mocks.executeSendAction.mockResolvedValueOnce({
      handledBy: "core",
      payload: { ok: true, messageId: "core-send-1" },
      sendResult: { channel: "gatewaychat", to: "user-123", via: "direct", mediaUrl: null },
    });
    const result = await runGatewayAction(
      "send",
      { target: "user-123", message: "durable hello" },
      {
        requireQueuePersistence: true,
      },
    );
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    expect(readMockCallArg(mocks.executeSendAction, "execute send call")).toMatchObject({
      ctx: { input: { requireQueuePersistence: true } },
    });
    expect(result).toMatchObject({ handledBy: "core" });
  });

  it("routes current-channel message-tool sends on gateway-delivery channels through message.action", async () => {
    const handleAction = vi.fn(async () => jsonResult({ ok: true, local: true }));
    setTestPlugin(
      {
        ...createGatewayActionPlugin({
          pluginId: "gatewaychat",
          label: "gatewaychat",
          blurb: "Gateway delivery test plugin.",
          actions: ["react"],
          gatewayActions: ["react"],
          messaging: { targetResolver: { looksLikeId: () => true } },
          handleAction,
        }),
        outbound: { deliveryMode: "gateway", sendText: vi.fn() },
      },
      "gatewaychat",
    );
    const resolveAgentRuntimeIdentityToken = vi.fn(async () => "agent-runtime-token");
    mocks.callGatewayLeastPrivilege.mockResolvedValueOnce({ ok: true, messageId: "gw-src-1" });

    const sameChannel = await runGatewayAction(
      "send",
      { target: "+12025550123", message: "WA-HISTORY-42" },
      {
        actionOrigin: "message-tool",
        sourceReplyFinal: true,
        sourceReplyToolCallId: "call-wa-42",
        messageActionAuthorization: {
          requesterAccountId: "default",
          toolContext: {
            currentChannelProvider: "gatewaychat",
            currentChannelId: "+12025550123",
            currentSourceTurnId: "turn-1",
          },
        },
        gateway: { resolveAgentRuntimeIdentityToken },
      },
    );
    expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
    expect(readMockCallArg(mocks.callGatewayLeastPrivilege, "gateway call")).toMatchObject({
      method: "message.action",
      agentRuntimeIdentityToken: "agent-runtime-token",
    });
    expect(resolveAgentRuntimeIdentityToken).toHaveBeenCalledWith({
      sourceReplyFinal: true,
      sourceReplyToolCallId: "call-wa-42",
    });
    expect(sameChannel).toMatchObject({ kind: "send", handledBy: "core" });
    expect(mocks.executeSendAction).not.toHaveBeenCalled();

    mocks.callGatewayLeastPrivilege.mockClear();
    mocks.executeSendAction.mockResolvedValueOnce({
      handledBy: "core",
      payload: { ok: true, messageId: "core-cross-1" },
      sendResult: { channel: "gatewaychat", to: "+12025550199", via: "gateway", mediaUrl: null },
    });
    await runGatewayAction(
      "send",
      { target: "+12025550199", message: "cross-channel" },
      {
        actionOrigin: "message-tool",
        messageActionAuthorization: {
          requesterAccountId: "default",
          toolContext: { currentChannelProvider: "telegram", currentChannelId: "tg-1" },
        },
      },
    );
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    expect(mocks.executeSendAction).toHaveBeenCalledOnce();
  });
});
