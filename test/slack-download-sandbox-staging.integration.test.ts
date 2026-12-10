import type { LookupAddress } from "node:dns";
import fs from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { Agent, EnvHttpProxyAgent, FormData, ProxyAgent } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { slackPlugin } from "../extensions/slack/api.js";
import { createSandboxedReadTool } from "../src/agents/agent-tools.read.js";
import { createSandboxBridgeReadFile } from "../src/agents/sandbox-media-paths.js";
import { assertSandboxPath } from "../src/agents/sandbox-paths.js";
import { createSandboxFsBridge } from "../src/agents/sandbox/fs-bridge.js";
import { createRemoteShellSandboxFsBridge } from "../src/agents/sandbox/remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "../src/agents/sandbox/remote-fs-bridge.test-helpers.js";
import { createSandboxTestContext } from "../src/agents/sandbox/test-fixtures.js";
import type { SandboxWorkspaceAccess } from "../src/agents/sandbox/types.js";
import { jsonResult } from "../src/agents/tools/common.js";
import { resolveMediaToolReferenceAccess } from "../src/agents/tools/media-tool-shared.js";
import { createMessageTool } from "../src/agents/tools/message-tool-execution.js";
import type { ChannelPlugin } from "../src/channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../src/config/config.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { STAGED_INPUT_GITIGNORE } from "../src/media/staged-inputs.js";
import { loadWebMediaRaw } from "../src/media/web-media.js";
import { withServer } from "../src/plugin-sdk/test-helpers/http-test-server.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../src/plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../src/test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";
import { createSolidPngBuffer } from "./helpers/image-fixtures.js";
import { createMessageReadAuthority } from "./message-read-authority.test-support.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("node:dns/promises") & { default: typeof import("node:dns/promises") }
  >();
  const lookup = (...a: Parameters<typeof actual.lookup>) =>
    a[0] === "files.slack.com"
      ? Promise.resolve([{ address: "93.184.216.34", family: 4 } satisfies LookupAddress])
      : actual.lookup(...a);
  return { ...actual, lookup, default: { ...actual.default, lookup } };
});

const REAL_FETCH = globalThis.fetch.bind(globalThis);
const CH = "C0123456789";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const PNG = createSolidPngBuffer(64, 64, { r: 20, g: 120, b: 220 });
const DL = { action: "download-file", channel: "slack", channelId: CH, fileId: "F0123456789" };
let seq = 0;

type Out = { content: Array<{ type: string; text?: string }>; details?: unknown };
const parseOut = (r: Out) => ({
  details: r.details as {
    ok?: boolean;
    path?: string;
    media?: { mediaUrl?: string; outbound?: boolean };
  },
  text: r.content.find((b) => b.type === "text")?.text,
  image: r.content.find((b) => b.type === "image"),
});

const mkBridge = (ws: string, agentWs: string, workspaceAccess: SandboxWorkspaceAccess) =>
  createSandboxFsBridge({
    sandbox: {
      ...createSandboxTestContext({
        overrides: {
          workspaceDir: ws,
          agentWorkspaceDir: agentWs,
          containerWorkdir: ws,
          workspaceAccess,
        },
      }),
      backend: { runShellCommand: createLocalRemoteShellScriptRunner() },
    },
  });

async function withSlack(
  opts: {
    access?: SandboxWorkspaceAccess;
    sandboxed?: boolean;
    image?: boolean;
    fileChannels?: string[];
    allowed?: boolean;
  },
  runTest: (f: {
    exec: (p: Record<string, unknown>) => Promise<Out>;
    dir: string;
    otherDir: string;
    mediaDir: string;
    bridge: ReturnType<typeof createSandboxFsBridge>;
    read: (p: string) => Promise<Out>;
    otherRead: (p: string) => Promise<Out>;
    posts: () => number;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only", prefix: "slack-dl-sbx-" }, async (state) => {
    const id = ++seq;
    const access = opts.access ?? "none";
    const sandboxed = opts.sandboxed !== false;
    const dir =
      access === "rw" ? state.workspaceDir : path.join(state.stateDir, "sandboxes", `a-${id}`);
    const otherDir = path.join(state.stateDir, "sandboxes", `b-${id}`);
    const mediaDir = state.statePath("media", "inbound");
    await Promise.all([dir, otherDir, mediaDir].map((d) => fs.mkdir(d, { recursive: true })));
    const bridge = mkBridge(dir, state.workspaceDir, access);
    const run = createMessageReadAuthority({
      runId: `slack-sbx-${id}`,
      sessionKey: `agent:main:slack:channel:${CH}`,
      requesterSenderId: "U_TEST",
      gatewayContext: "resolved",
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: CH,
        currentMessagingTarget: `channel:${CH}`,
        currentChatType: "channel",
      },
    });
    const cfg: OpenClawConfig = {
      agents: {
        defaults: {
          sandbox: sandboxed ? { mode: "all", workspaceAccess: access } : { mode: "off" },
        },
        entries: { main: { workspace: state.workspaceDir } },
      },
      channels: {
        slack: {
          enabled: true,
          botToken: `xoxb-sbx-${id}`,
          groupPolicy: "allowlist",
          channels: { [CH]: { enabled: opts.allowed !== false } },
        },
      },
    };
    setActivePluginRegistry(
      createTestRegistry([
        { pluginId: "slack", source: "test", plugin: { ...slackPlugin, status: undefined } },
      ]),
    );
    setRuntimeConfigSnapshot(cfg, cfg);
    const mime = opts.image ? "image/png" : "application/pdf";
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY"]) {
      vi.stubEnv(k, undefined);
    }
    vi.stubEnv("SLACK_API_URL", "https://slack.com/api/");
    let posts = 0;
    const file = {
      id: DL.fileId,
      name: opts.image ? "chart.png" : "report.pdf",
      mimetype: mime,
      url_private_download: "https://files.slack.com/file",
      channels: opts.fileChannels ?? [CH],
    };
    try {
      await withServer(
        (req, res) => {
          void buffer(req).then(() => {
            const p = new URL(req.url!, "http://fixture.invalid").pathname;
            if (p.startsWith("/slack.com/api/")) {
              const body = p.endsWith("files.info")
                ? { ok: true, file }
                : p.endsWith("chat.postMessage")
                  ? { ok: true, channel: CH, ts: `1700000000.00010${++posts}` }
                  : { ok: true, channel: { id: CH, is_channel: true } };
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(body));
              return;
            }
            res.writeHead(200, { "content-type": mime });
            res.end(opts.image ? PNG : PDF);
          });
        },
        async (baseUrl) => {
          const routeFetch = async (
            input: RequestInfo | URL,
            init?: RequestInit & { dispatcher?: unknown },
          ) => {
            const u = new URL(input instanceof Request ? input.url : String(input));
            const { dispatcher: _d, ...wireInit } = init ?? {};
            return await REAL_FETCH(`${baseUrl}/${u.host}${u.pathname}${u.search}`, wireInit);
          };
          const deps = { Agent, EnvHttpProxyAgent, FormData, ProxyAgent, fetch: routeFetch };
          vi.stubGlobal("fetch", routeFetch);
          vi.stubGlobal("__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__", deps);
          const sbxArgs = sandboxed
            ? { sandboxRoot: dir, sandboxContainerWorkdir: dir, sandboxFsBridge: bridge }
            : {};
          const tool = run.wrap(
            createMessageTool({
              ...run.options,
              config: cfg,
              workspaceDir: state.workspaceDir,
              ...sbxArgs,
            }),
          );
          const r1 = createSandboxedReadTool({ root: dir, bridge });
          const r2 = createSandboxedReadTool({
            root: otherDir,
            bridge: mkBridge(otherDir, state.workspaceDir, access),
          });
          await runTest({
            exec: (p) => tool.execute(`call-${id}`, p),
            dir,
            otherDir,
            mediaDir,
            bridge,
            read: (p) => r1.execute("r", { path: p }),
            otherRead: (p) => r2.execute("o", { path: p }),
            posts: () => posts,
          });
        },
      );
    } finally {
      vi.unstubAllGlobals();
      run.dispose();
    }
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
});

describe("Slack download-file sandbox staging", () => {
  it.each(["none", "ro", "rw"] as const)(
    "stages downloaded PDF into calling sandbox under workspaceAccess=%s and isolates other sessions",
    async (access) => {
      await withSlack({ access }, async (f) => {
        if (access === "ro") {
          await expect(
            f.bridge.createFileExclusive!({ filePath: "guest.txt", data: "x" }),
          ).rejects.toThrow(/read-only/i);
        }
        const { details, text } = parseOut(await f.exec(DL));
        const p = details.path!;
        expect(details.ok).toBe(true);
        expect(JSON.stringify(await f.read(p))).toContain("[application/pdf]");
        const sbx = { root: f.dir, bridge: f.bridge, workspaceOnly: true };
        const { resolvedPath } = await resolveMediaToolReferenceAccess({
          input: p,
          isDataUrl: false,
          workspaceDir: f.dir,
          sandbox: sbx,
        });
        await assertSandboxPath({ filePath: resolvedPath!, cwd: f.dir, root: f.dir });
        const loaded = await loadWebMediaRaw(resolvedPath!, {
          maxBytes: 10 * 1024 * 1024,
          sandboxValidated: true,
          readFile: createSandboxBridgeReadFile({ sandbox: sbx }),
        });
        expect(loaded.contentType).toBe("application/pdf");
        expect(loaded.buffer).toEqual(PDF);
        expect(p).toMatch(/^media\/inbound\/openclaw-staged-[\da-f-]+\/input-.*\.pdf$/u);
        expect(details.media).toMatchObject({ mediaUrl: p, outbound: false });
        expect(JSON.parse(text!)).toMatchObject({
          ok: true,
          path: p,
          media: { mediaUrl: p, outbound: false },
        });
        await expect(fs.readFile(path.join(f.dir, p))).resolves.toEqual(PDF);
        await expect(
          fs.readFile(path.join(path.dirname(path.join(f.dir, p)), ".gitignore"), "utf8"),
        ).resolves.toBe(STAGED_INPUT_GITIGNORE);
        await expect(f.otherRead(p)).rejects.toThrow();
        await expect(fs.readdir(f.otherDir)).resolves.toEqual([]);
      });
    },
  );

  it("stages downloaded image while preserving inline content and leaves unsandboxed runs untouched", async () => {
    await withSlack({ access: "ro", image: true }, async (f) => {
      const { details, text, image } = parseOut(await f.exec(DL));
      expect(image).toBeDefined();
      expect(text).not.toContain(f.mediaDir);
      expect(details.path).toMatch(/^media\/inbound\/openclaw-staged-[\da-f-]+\/input-.*\.png$/u);
      expect(details.media).toMatchObject({ mediaUrl: details.path, outbound: false });
      await expect(fs.readFile(path.join(f.dir, details.path!))).resolves.toEqual(PNG);
    });
    await withSlack({ sandboxed: false }, async (f) => {
      const { details } = parseOut(await f.exec(DL));
      expect(details.ok).toBe(true);
      expect(path.dirname(details.path!)).toBe(f.mediaDir);
      await expect(fs.readdir(f.dir)).resolves.toEqual([]);
    });
  });

  it("stages nothing when scope proof fails, channel access is denied, or sending outbound", async () => {
    await withSlack({ access: "none", fileChannels: ["C_OTHER"] }, async (f) => {
      expect(parseOut(await f.exec(DL)).details.ok).toBe(false);
      await expect(fs.readdir(f.dir)).resolves.toEqual([]);
    });
    await withSlack({ access: "ro", allowed: false }, async (f) => {
      await expect(f.exec(DL)).rejects.toThrow(/not allowed/i);
      await expect(fs.readdir(f.dir)).resolves.toEqual([]);
    });
    await withSlack({ access: "ro" }, async (f) => {
      await f.exec({
        action: "send",
        channel: "slack",
        target: `channel:${CH}`,
        threadId: "1700000000.000001",
        replyBroadcast: true,
        message: "hello",
      });
      expect(f.posts()).toBe(1);
      await expect(fs.readdir(f.dir)).resolves.toEqual([]);
    });
  });

  it("refuses files outside the trusted media store and supports remote sandbox bridges", async () => {
    await withOpenClawTestState({ layout: "state-only", prefix: "slack-dl-bound-" }, async (st) => {
      const local = st.statePath("s-l");
      const remote = st.statePath("s-r");
      const media = st.statePath("media", "inbound");
      await Promise.all([local, remote, media].map((d) => fs.mkdir(d, { recursive: true })));
      const secret = path.join(st.root, "secret.txt");
      const inbound = path.join(media, "note.txt");
      await Promise.all([fs.writeFile(secret, "no-copy"), fs.writeFile(inbound, "remote-ok")]);
      let ret = secret;
      const ch = "sandboxdl" as ChannelPlugin["id"];
      const plugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: ch,
          capabilities: { chatTypes: ["direct"], media: true },
          config: {
            listAccountIds: () => ["default"],
            isConfigured: () => true,
            resolveAccount: () => ({ enabled: true }),
          },
        }),
        outbound: {
          deliveryMode: "direct",
          resolveTarget: ({ to }) => ({ ok: true, to: to ?? "u1" }),
          sendText: async () => ({ channel: ch, messageId: "m1" }),
        },
        actions: {
          describeMessageTool: () => ({ actions: ["download-file"] }),
          supportsAction: ({ action }) => action === "download-file",
          handleAction: async () =>
            jsonResult({ ok: true, path: ret, media: { mediaUrl: ret, outbound: false } }),
        },
      };
      setActivePluginRegistry(createTestRegistry([{ pluginId: ch, source: "test", plugin }]));
      const cfg: OpenClawConfig = {
        agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "none", backend: "ssh" } } },
        channels: { [ch]: { enabled: true } },
      };
      setRuntimeConfigSnapshot(cfg, cfg);
      const bridge = createRemoteShellSandboxFsBridge({
        sandbox: createSandboxTestContext({
          overrides: {
            workspaceDir: local,
            agentWorkspaceDir: st.workspaceDir,
            containerWorkdir: remote,
            workspaceAccess: "none",
          },
        }),
        runtime: {
          remoteWorkspaceDir: remote,
          remoteAgentWorkspaceDir: remote,
          runRemoteShellScript: createLocalRemoteShellScriptRunner(),
        },
      });
      const tool = createMessageTool({
        config: cfg,
        conversationReadOrigin: "direct-operator",
        agentSessionKey: "agent:main:sandboxdl:direct:u1",
        workspaceDir: st.workspaceDir,
        sandboxRoot: local,
        sandboxFsBridge: bridge,
      });
      const dl = async (id: string) =>
        parseOut(await tool.execute(id, { action: "download-file", channel: ch })).details.path!;
      expect(await dl("out")).toBe(secret);
      expect(await fs.readdir(remote)).toEqual([]);
      expect(await fs.readdir(local)).toEqual([]);
      ret = inbound;
      const staged = await dl("rem");
      expect(staged).toMatch(/^media\/inbound\/openclaw-staged-[\da-f-]+\/input-note\.txt$/u);
      const remoteRead = createSandboxedReadTool({ root: local, bridge });
      expect(JSON.stringify(await remoteRead.execute("rr", { path: staged }))).toContain(
        "remote-ok",
      );
      expect(await fs.readdir(local)).toEqual([]);
    });
  });
});
