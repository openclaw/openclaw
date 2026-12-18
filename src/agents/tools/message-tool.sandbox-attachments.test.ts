import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import type { ChannelOutboundContext } from "../../channels/plugins/outbound.types.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewayScopedTools } from "../../gateway/tool-resolution.js";
import * as messageActionRunner from "../../infra/outbound/message-action-runner.js";
import { STAGED_INPUT_GITIGNORE } from "../../media/staged-inputs.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { createOpenClawCodingTools } from "../agent-tools.js";
import { createSandboxedReadTool } from "../agent-tools.read.js";
import { createOpenClawTools } from "../openclaw-tools.js";
import { createSandboxFsBridge } from "../sandbox/fs-bridge.js";
import { createRemoteShellSandboxFsBridge } from "../sandbox/remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "../sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import type { SandboxWorkspaceAccess } from "../sandbox/types.js";
import { registerAgentWorkspaceAccess } from "../workspace-access.js";
import { runWithAgentWorkspaceReadiness } from "../workspace-readiness.js";
import { jsonResult } from "./common.js";
import { createMessageTool } from "./message-tool-execution.js";

const channel = "sandboxchat" as ChannelPlugin["id"];
const cfg = { channels: { sandboxchat: { enabled: true } } } as OpenClawConfig;
const runMessageAction = messageActionRunner.runMessageAction;

beforeEach(() => {
  vi.spyOn(messageActionRunner, "runMessageAction").mockImplementation((input) =>
    runMessageAction({ ...input, skipQueue: true }),
  );
});

function createSandboxContext(workspaceDir: string) {
  return createSandboxTestContext({
    overrides: {
      backendId: "test",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      containerWorkdir: "/sandbox",
    },
  });
}

function registerAttachmentPlugin(options: {
  sendMedia?: NonNullable<ChannelPlugin["outbound"]>["sendMedia"];
  actions?: ChannelPlugin["actions"];
}) {
  const plugin: ChannelPlugin = {
    ...createChannelTestPluginBase({
      id: channel,
      capabilities: { chatTypes: ["direct"], media: true },
      config: { isConfigured: () => true, resolveAccount: () => ({ enabled: true }) },
    }),
    messaging: {
      normalizeTarget: (raw) => raw.trim() || undefined,
      targetResolver: { looksLikeId: (raw) => raw.trim().length > 0 },
    },
    outbound: {
      deliveryMode: "direct",
      resolveTarget: ({ to }) => ({ ok: true, to: to ?? "recipient" }),
      sendText: async () => ({ channel, messageId: "text" }),
      sendMedia: options.sendMedia,
    },
    actions: options.actions,
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: channel, source: "test", plugin }]));
}

afterEach(() => {
  vi.restoreAllMocks();
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

async function createBridge(stateDir: string, mirrored: boolean, contents: string) {
  const workspaceDir = path.join(stateDir, mirrored ? "host-mirror" : "remote-workspace");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, "chart.txt"), contents);
  const sandbox = createSandboxContext(path.join(stateDir, "host-mirror"));
  return mirrored
    ? createSandboxFsBridge({
        sandbox: {
          ...sandbox,
          backend: {
            runShellCommand: async () => ({
              stdout: Buffer.from("/sandbox/chart.txt\n"),
              stderr: Buffer.alloc(0),
              code: 0,
            }),
          },
        },
      })
    : createRemoteShellSandboxFsBridge({
        sandbox,
        runtime: {
          remoteWorkspaceDir: workspaceDir,
          remoteAgentWorkspaceDir: workspaceDir,
          runRemoteShellScript: createLocalRemoteShellScriptRunner(),
        },
      });
}

it.each([
  ["remote-only bridge with an empty host mirror", false, true],
  ["standard mirrored sandbox bridge", true, true],
  ["denied workspace read policy", false, false],
] as const)("gates media through the %s", async (_name, mirrored, allowed) => {
  await withTempDir("message-tool-sandbox-media-", async (tempDir) => {
    const stateDir = await fs.realpath(tempDir);
    const hostMirrorDir = path.join(stateDir, "host-mirror");
    await fs.mkdir(hostMirrorDir, { recursive: true });
    const expectedBytes = mirrored ? "mirrored chart" : "remote chart";
    const bridge = await createBridge(stateDir, mirrored, expectedBytes);
    const bridgeReadFile = vi.spyOn(bridge, "readFile");
    const deliveredBytes: Buffer[] = [];
    const denied = "sandbox media access was denied";
    const sendMedia = vi.fn(async (ctx: ChannelOutboundContext) => {
      if (!ctx.mediaAccess?.readFile || !ctx.mediaUrl) {
        throw new Error(denied);
      }
      deliveredBytes.push(await ctx.mediaAccess.readFile(ctx.mediaUrl));
      return { channel, messageId: "sandbox-media-1" };
    });
    registerAttachmentPlugin({ sendMedia });
    const config: OpenClawConfig = allowed
      ? cfg
      : { ...cfg, tools: { allow: ["message"], deny: ["read"] } };
    const tool = createMessageTool({
      config,
      conversationReadOrigin: "direct-operator",
      sandboxRoot: hostMirrorDir,
      sandboxContainerWorkdir: "/sandbox",
      sandboxFsBridge: bridge,
      sandboxWorkspaceMediaReadAllowed: allowed,
    });
    const pending = tool.execute("sandbox-media-send", {
      action: "send",
      channel,
      target: "recipient",
      message: "chart ready",
      media: "/sandbox/chart.txt",
    });
    if (allowed) {
      await pending;
      expect(deliveredBytes).toEqual([Buffer.from(expectedBytes)]);
    } else {
      await expect(pending).rejects.toThrow(denied);
      expect(bridgeReadFile).not.toHaveBeenCalled();
    }
    expect(sendMedia).toHaveBeenCalledTimes(1);
  });
});

function registerAttachmentActions(delivered: Record<string, unknown>[]) {
  registerAttachmentPlugin({
    actions: {
      describeMessageTool: () => ({
        actions: ["send", "sendAttachment"],
        mediaSourceParams: ["asset"],
      }),
      supportsAction: ({ action }) => action === "send" || action === "sendAttachment",
      handleAction: async ({ params }) => {
        delivered.push({
          ...params,
          ...(typeof params.asset === "string"
            ? { buffer: (await fs.readFile(params.asset)).toString("base64") }
            : {}),
        });
        return jsonResult({ ok: true });
      },
    },
  });
}

it.each([
  { name: "provider denies read", full: true, denied: true, registered: false, allowed: false },
  {
    name: "Gateway provider denies read",
    gateway: true,
    full: true,
    denied: true,
    registered: false,
    allowed: false,
  },
  {
    name: "Gateway provider allows read",
    gateway: true,
    full: true,
    denied: false,
    registered: false,
    allowed: true,
  },
  {
    name: "registered workspace, agent default",
    full: false,
    denied: false,
    registered: true,
    allowed: false,
  },
  {
    name: "registered workspace, full session",
    full: true,
    denied: false,
    registered: true,
    allowed: true,
  },
])(
  "checks assembled attachment authority: $name",
  async ({ full, denied, registered, allowed, gateway }) => {
    await withTempDir("message-tool-assembled-", async (tempDir) => {
      const root = await fs.realpath(tempDir);
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const workspace = path.join(root, "workspace");
      const file = path.join(root, "project", "report.txt");
      await fs.mkdir(workspace);
      await fs.mkdir(path.dirname(file));
      await fs.writeFile(file, "project report");
      const delivered: Record<string, unknown>[] = [];
      registerAttachmentActions(delivered);
      if (registered) {
        onTestFinished(
          registerAgentWorkspaceAccess(workspace, {
            bridge: { readFile: vi.fn(), stat: vi.fn(), writeFile: vi.fn() },
            outboundMedia: { localRoots: [workspace], readFile: vi.fn() },
          }),
        );
      }
      const config: OpenClawConfig = {
        ...cfg,
        agents: { entries: { main: { workspace } } },
        tools: {
          codeMode: false,
          toolSearch: false,
          fs: { workspaceOnly: full },
          byProvider: denied ? { example: { deny: ["read"] } } : undefined,
        },
      };
      setRuntimeConfigSnapshot(config);
      const options = {
        agentDir: path.join(root, "agent"),
        workspaceDir: workspace,
        modelProvider: "example",
        sessionPermissionPolicy: full ? { mode: "full" as const, root: workspace } : undefined,
      };
      const tools = gateway
        ? (
            await resolveGatewayScopedTools({
              ...options,
              cfg: config,
              surface: "loopback",
              sessionKey: "agent:main:attachment",
              senderIsOwner: true,
              mediatedToolNames: ["read"],
              disablePluginTools: true,
            })
          ).tools
        : createOpenClawCodingTools({ ...options, config });
      expect(tools.some((candidate) => candidate.name === "read")).toBe(!denied);
      const message = tools.find((candidate) => candidate.name === "message");
      if (!message) {
        throw new Error("Message tool was not registered");
      }
      const send = message.execute("assembled-send", {
        action: "sendAttachment",
        channel,
        target: "recipient",
        media: file,
      });
      if (allowed) {
        await send;
        expect(Buffer.from(String(delivered[0]?.buffer), "base64").toString()).toBe(
          "project report",
        );
      } else {
        await expect(send).rejects.toThrow(/not under an allowed directory/i);
        expect(delivered).toEqual([]);
      }
    });
  },
);

it.each([
  ["media", "ready"],
  ["asset", "ready"],
  ["media", "revoked"],
] as const)("gates retained %s execute against a %s workspace owner", async (mediaKey, outcome) => {
  await withTempDir("message-tool-workspace-ready-", async (tempDir) => {
    const workspaceDir = await fs.realpath(tempDir);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
    const delivered: Record<string, unknown>[] = [];
    registerAttachmentActions(delivered);
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: workspaceDir } },
      ...cfg,
    };
    const waiting = createDeferred();
    const ready = createDeferred();
    const sessionKey = "agent:main:attachment-readiness";
    const contents = "%PDF-1.4\nsynthetic report\n%%EOF";
    const permission = new AbortController();
    const waitUntilReady = vi.fn(() => {
      waiting.resolve();
      return ready.promise;
    });
    const tool = await runWithAgentWorkspaceReadiness(
      { sessionKey, waitUntilReady, assertCurrent: () => permission.signal.throwIfAborted() },
      async () =>
        createMessageTool({
          config,
          agentSessionKey: mediaKey === "asset" ? "agent:main:source-policy" : sessionKey,
          runSessionKey: mediaKey === "asset" ? sessionKey : undefined,
          workspaceDir,
          conversationReadOrigin: "direct-operator",
        }),
    );
    const execute = (id: string, params: Record<string, unknown>) =>
      tool.execute(id, { channel, target: "recipient", ...params });
    const media = path.join(workspaceDir, "assets/report.pdf");
    const pending = execute("local-attachment", {
      action: "sendAttachment",
      [mediaKey]: media,
    });
    void pending.catch(() => {});
    try {
      await awaitGateBeforeSettlement(
        waiting.promise,
        pending,
        "Local attachment read did not wait for workspace preparation",
      );
      expect(delivered).toEqual([]);
      if (outcome === "ready") {
        for (const args of [
          { action: "send", message: "Text while checkout is pending." },
          { action: "send", media: "https://example.com/remote.pdf" },
          {
            action: "sendAttachment",
            buffer: Buffer.from("inline bytes").toString("base64"),
            filename: "inline.txt",
          },
        ]) {
          await execute("independent-attachment", args);
        }
        expect(delivered).toHaveLength(3);
        expect(waitUntilReady).toHaveBeenCalledOnce();
        await fs.mkdir(path.dirname(media), { recursive: true });
        await fs.writeFile(media, contents);
        ready.resolve();
        await pending;
        expect(Buffer.from(String(delivered[3]?.buffer), "base64").toString()).toBe(contents);
      } else {
        permission.abort(new Error("workspace owner revoked"));
        ready.resolve();
        await expect(pending).rejects.toThrow("workspace owner revoked");
        expect(delivered).toEqual([]);
      }
    } finally {
      ready.resolve();
      await pending.catch(() => {});
    }
  });
});

it.each(["none", "ro"] as const)("stages download-file into sandbox (%s)", async (wa) => {
  await withOpenClawTestState({ layout: "state-only", prefix: "dl-sbx-" }, async (st) => {
    const dirs = [
      st.statePath("a"),
      st.statePath("b"),
      st.statePath("media", "inbound"),
      st.statePath("r"),
      st.statePath("l"),
    ] as const;
    const [dir, other, media, remote, local] = dirs;
    await Promise.all(dirs.map((d) => fs.mkdir(d, { recursive: true })));
    const f = (n: string) => path.join(media, n);
    const secret = path.join(st.root, "s.txt");
    await Promise.all([
      fs.writeFile(f("r.pdf"), "%PDF-1.4\n%%EOF\n"),
      fs.writeFile(f("c.png"), "png"),
      fs.writeFile(secret, "no"),
    ]);
    const runner = createLocalRemoteShellScriptRunner();
    const mkCtx = (
      workspaceDir: string,
      containerWorkdir = workspaceDir,
      workspaceAccess: SandboxWorkspaceAccess = wa,
    ) =>
      createSandboxTestContext({
        overrides: {
          workspaceDir,
          agentWorkspaceDir: st.workspaceDir,
          containerWorkdir,
          workspaceAccess,
        },
      });
    type Bridge = ReturnType<typeof createSandboxFsBridge>;
    const mkBridge = (ws: string): Bridge =>
      createSandboxFsBridge({ sandbox: { ...mkCtx(ws), backend: { runShellCommand: runner } } });
    const bridge = mkBridge(dir);
    const mkRes = (p: string, ct?: string) =>
      jsonResult({ ok: true, path: p, media: { mediaUrl: p, contentType: ct, outbound: false } });
    let reply = () => mkRes(f("r.pdf"), "application/pdf");
    registerAttachmentPlugin({
      actions: {
        describeMessageTool: () => ({ actions: ["download-file"] }),
        supportsAction: ({ action }) => action === "download-file",
        handleAction: async () => reply(),
      },
    });
    const sbx: OpenClawConfig = {
      ...cfg,
      agents: { defaults: { sandbox: { mode: "all", workspaceAccess: wa } } },
    };
    setRuntimeConfigSnapshot(sbx, sbx);
    const dl = (sandboxRoot: string, sandboxFsBridge: Bridge) =>
      createMessageTool({
        config: sbx,
        conversationReadOrigin: "direct-operator",
        agentSessionKey: `agent:main:${channel}:direct:u1`,
        workspaceDir: st.workspaceDir,
        sandboxRoot,
        sandboxContainerWorkdir: sandboxRoot,
        sandboxFsBridge,
      }).execute("dl", { action: "download-file", channel });
    const pathOf = (r: { details?: unknown }) => (r.details as { path: string }).path;
    const readStr = async (root: string, b: Bridge, p: string) =>
      JSON.stringify(await createSandboxedReadTool({ root, bridge: b }).execute("r", { path: p }));
    const res = await dl(dir, bridge);
    const staged = pathOf(res);
    expect(staged).toMatch(/^media\/inbound\/openclaw-staged-[\da-f-]+\/input-r\.pdf$/u);
    expect(res.details).toMatchObject({ path: staged, media: { mediaUrl: staged } });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ path: staged });
    expect(await readStr(dir, bridge, staged)).toContain("[application/pdf]");
    const gi = path.join(path.dirname(path.join(dir, staged)), ".gitignore");
    await expect(fs.readFile(gi, "utf8")).resolves.toBe(STAGED_INPUT_GITIGNORE);
    await expect(readStr(other, mkBridge(other), staged)).rejects.toThrow();
    if (wa === "none") {
      reply = () => ({
        ...mkRes(f("c.png"), "image/png"),
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      });
      const img = await dl(dir, bridge);
      expect(img.content[0]?.type).toBe("image");
      expect(pathOf(img)).toMatch(/input-c\.png$/u);
      reply = () => mkRes(secret);
      expect(pathOf(await dl(dir, bridge))).toBe(secret);
    } else {
      const rBridge = createRemoteShellSandboxFsBridge({
        sandbox: mkCtx(local, remote, "none"),
        runtime: {
          remoteWorkspaceDir: remote,
          remoteAgentWorkspaceDir: remote,
          runRemoteShellScript: runner,
        },
      });
      const rPath = pathOf(await dl(local, rBridge));
      expect(rPath).toMatch(/input-r\.pdf$/u);
      expect(await fs.readdir(local)).toEqual([]);
      expect(await readStr(local, rBridge, rPath)).toContain("[application/pdf]");
      await fs.writeFile(f("big.zip"), "");
      await fs.truncate(f("big.zip"), 60 * 1024 * 1024);
      reply = () =>
        jsonResult({
          ok: true,
          fileId: "F1",
          fileName: "report.zip",
          path: f("big.zip"),
          media: { mediaUrl: f("big.zip"), contentType: "application/zip", outbound: false },
        });
      const big = await dl(local, rBridge);
      const note =
        "[media unavailable: report.zip (60MB) is larger than the 50MB limit for files copied to a remote workspace; an operator can raise agents.defaults.mediaMaxMb]";
      expect(big.details).toEqual({ ok: false, fileId: "F1", error: note });
      expect(JSON.stringify(big.content)).not.toContain(f("big.zip"));
    }
  });
});

it.each([
  {
    name: "prepared full session over workspace-only config",
    factory: true,
    configured: true,
    workspaceOnly: false,
    allowed: true,
  },
  {
    name: "full session over workspace-only config",
    factory: false,
    configured: true,
    workspaceOnly: false,
    allowed: true,
  },
  {
    name: "workspace session over unrestricted config",
    factory: false,
    configured: false,
    workspaceOnly: true,
    allowed: false,
  },
  {
    name: "unprepared factory config fallback",
    factory: false,
    configured: true,
    workspaceOnly: undefined,
    allowed: false,
  },
])(
  "uses granted filesystem rights for $name",
  async ({ configured, workspaceOnly, allowed, factory }) => {
    await withTempDir("message-tool-session-media-", async (tempDir) => {
      const root = await fs.realpath(tempDir);
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      const workspace = path.join(root, "canonical");
      const sessionRoot = path.join(root, "session");
      const inputs = path.join(root, "state", "attachments", "subagents");
      const granted = path.join(inputs, "child");
      const outside = path.join(root, "outside");
      await Promise.all([workspace, sessionRoot, outside].map((dir) => fs.mkdir(dir)));
      const contents = "session attachment";
      for (const dir of [workspace, sessionRoot, outside]) {
        await fs.writeFile(path.join(dir, "report.txt"), contents);
      }
      const delivered: Record<string, unknown>[] = [];
      registerAttachmentActions(delivered);
      const options = {
        config: {
          ...cfg,
          agents: { entries: { main: { workspace } } },
          tools: { fs: { workspaceOnly: configured } },
        },
        agentId: "main",
        workspaceDir: workspace,
        conversationReadOrigin: "direct-operator" as const,
        ...(workspaceOnly === undefined
          ? {}
          : { fsPolicy: { workspaceOnly, root: sessionRoot, readOnlyRoots: [granted] } }),
      };
      const tool = factory
        ? createOpenClawTools({
            ...options,
            fsPolicy: undefined,
            agentDir: path.join(root, "agent"),
            sessionPermissionPolicy: { mode: "full", root: sessionRoot },
          }).find((candidate) => candidate.name === "message")
        : createMessageTool(options);
      if (!tool) {
        throw new Error("Message tool was not registered");
      }
      const send = (dir: string) =>
        tool.execute("session-media", {
          action: "sendAttachment",
          channel,
          target: "recipient",
          media: path.join(dir, "report.txt"),
        });
      if (allowed) {
        await send(outside);
        expect(Buffer.from(String(delivered[0]?.buffer), "base64").toString()).toBe(contents);
      } else {
        await expect(send(outside)).rejects.toThrow(/not under an allowed directory/i);
        expect(delivered).toHaveLength(0);
      }
      if (workspaceOnly === true) {
        await send(sessionRoot);
        expect(Buffer.from(String(delivered[0]?.buffer), "base64").toString()).toBe(contents);
        await expect(send(workspace)).rejects.toThrow(/not under an allowed directory/i);
        expect(delivered).toHaveLength(1);

        const sibling = path.join(inputs, "other-child");
        for (const dir of [granted, sibling]) {
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, "report.txt"), "child input");
        }
        await expect(send(sibling)).rejects.toThrow(/not under an allowed directory/i);
        await send(granted);
        expect(Buffer.from(String(delivered[1]?.buffer), "base64").toString()).toBe("child input");
      }
    });
  },
);
