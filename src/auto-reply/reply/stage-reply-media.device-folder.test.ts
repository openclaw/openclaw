import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createCoreCodingTools } from "../../agents/core-coding-tools.js";
import { detectAndLoadPromptImages } from "../../agents/embedded-agent-runner/run/images.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import { prepareCoreToolPolicy } from "../../agents/prepared-tool-surface.js";
import { makeGatewayContext } from "../../agents/subagents/spawn/subagent-spawn.in-process-gateway.test-support.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { TINY_PNG_BASE64 } from "../../gateway/server-methods/chat-message.test-fixtures.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import type { WorkerSessionPlacementRecord } from "../../gateway/worker-environments/placement-record.js";
import { cleanOldMedia } from "../../media/store.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  createSandboxMediaContexts,
  withSandboxMediaTempHome as withHome,
} from "../stage-sandbox-media.test-harness.js";
import { stageReplyMedia } from "./stage-reply-media.js";

async function stage(
  home: string,
  sessionEntry: SessionEntry,
  {
    sessionKey = "agent:main:main",
    cfg = {},
    run,
    image = false,
  }: {
    sessionKey?: string;
    cfg?: OpenClawConfig;
    run?: Parameters<typeof stageReplyMedia>[0]["run"];
    image?: boolean;
  } = {},
) {
  const source = path.join(
    home,
    ".openclaw",
    "media",
    "inbound",
    image ? "synthetic.png" : "synthetic.txt",
  );
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(
    source,
    image ? Buffer.from(TINY_PNG_BASE64, "base64") : sessionEntry.sessionId,
  );
  const workspaceDir = path.join(home, "workspace");
  const contexts = createSandboxMediaContexts(source);
  contexts.ctx.media![0]!.contentType = image ? "image/png" : "text/plain";
  const result = await stageReplyMedia({
    run,
    ...contexts,
    cfg,
    agentId: "main",
    sessionKey,
    workspaceDir,
    sessionEntry,
  });
  return { source, workspaceDir, ctx: contexts.ctx, result };
}

const entry: SessionEntry = { sessionId: "session", updatedAt: 1 };

it("keeps device-folder media in managed storage instead of the Gateway workspace", () =>
  withHome("device-folder-media-", async (home) => {
    const { source, workspaceDir, ctx, result } = await stage(home, {
      ...entry,
      deviceFolder: { deviceId: "device", path: "/folder" },
    });

    expect(result.staged.size).toBe(0);
    expect(ctx.media?.[0]?.path).toBe(source);
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  }));

const placement = {
  sessionId: entry.sessionId,
  sessionKey: "agent:main:main",
  agentId: "main",
  executionMode: "remote-exec",
  generation: 1,
  turnClaim: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  stateChangedAtMs: 1,
  environmentId: null,
  activeOwnerEpoch: null,
  workspaceBaseManifestRef: null,
  remoteWorkspaceDir: null,
  workerBundleHash: null,
  lastTranscriptAckCursor: null,
  lastLiveEventAckCursor: null,
  terminalReason: null,
  terminalAtMs: null,
  recoveryError: null,
} as const;

it.each<{ record?: WorkerSessionPlacementRecord; gatewayFiles: string[] }>([
  { record: { ...placement, state: "requested" }, gatewayFiles: [] },
  { record: { ...placement, state: "local" }, gatewayFiles: ["media"] },
  { gatewayFiles: ["media"] },
])(
  "copies workspace-only media into the Gateway workspace only when the turn runs there ($record.state)",
  ({ record, gatewayFiles }) =>
    withHome("worker-media-", async (home) => {
      const context: GatewayRequestContext = {
        ...makeGatewayContext(),
        workerSessionPlacementService: {
          getMany: (ids) =>
            new Map(record && ids.includes(record.sessionId) ? [[record.sessionId, record]] : []),
        },
      };
      const { source, workspaceDir, ctx, result } = await withPluginRuntimeGatewayRequestScope(
        { context, isWebchatConnect: () => false },
        () => stage(home, { ...entry, permissionMode: "guarded" }),
      );

      expect(result.staged.size).toBe(gatewayFiles.length);
      expect(ctx.media?.[0]?.path === source).toBe(gatewayFiles.length === 0);
      expect(await fs.readdir(workspaceDir).catch(() => [])).toEqual(gatewayFiles);
    }),
);

it("keeps host inputs readable per session without populating the shared workspace", () =>
  withHome("gateway-media-", async (home) => {
    const first = await stage(home, entry, { sessionKey: "agent:main:direct:first" });
    const second = await stage(
      home,
      { ...entry, sessionId: "second" },
      { sessionKey: "agent:main:direct:second" },
    );
    const firstPath = first.result.staged.get(0)!;
    expect(await fs.readFile(firstPath, "utf8")).toBe("session");
    expect(await fs.readFile(second.result.staged.get(0)!, "utf8")).toBe("second");
    expect(first.ctx.media?.[0]?.workspaceDir).not.toBe(second.ctx.media?.[0]?.workspaceDir);
    await expect(fs.stat(first.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });

    await fs.utimes(firstPath, 1, 1);
    await cleanOldMedia(3_600_000, { recursive: true, pruneEmptyDirs: true });
    await expect(fs.stat(firstPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(second.result.staged.get(0)!, "utf8")).resolves.toBe("second");
  }));

it.each([
  {
    source: "the session",
    session: { ...entry, permissionMode: "workspace" as const },
    cfg: {},
  },
  { source: "the configuration", session: entry, cfg: { tools: { fs: { workspaceOnly: true } } } },
])("keeps inputs readable when $source restricts tools to the workspace", ({ session, cfg }) =>
  withHome("workspace-media-", async (home) => {
    const { workspaceDir, result } = await stage(home, session, { cfg });
    const staged = result.staged.get(0)!;
    expect(path.relative(workspaceDir, staged).split(path.sep)[0]).toBe("media");
    expect(await fs.readFile(staged, "utf8")).toBe("session");
  }),
);

it("uses the admitted restriction when the stored session has full access", () =>
  withHome("admitted-media-", async (home) => {
    const { workspaceDir, result } = await stage(
      home,
      { ...entry, permissionMode: "full" },
      {
        run: { admittedSessionSettings: { permissionMode: "workspace" } },
      },
    );
    expect(path.relative(workspaceDir, result.staged.get(0)!).split(path.sep)[0]).toBe("media");
  }));

it("keeps a participant's upload readable through the workspace guard", () =>
  withHome("participant-media-", async (home) => {
    const sessionKey = "agent:main:shared";
    const root = path.join(home, "workspace");
    const operatorAuthority = createParticipationTestAuthority({
      kind: "send",
      sessionKey,
      profileId: "guest",
      tools: ["read"],
      source: {
        agentId: "main",
        sessionId: entry.sessionId,
        lifecycleRevision: null,
        creatorProfileId: "owner",
        root,
      },
    });
    const { result } = await stage(home, entry, { sessionKey, run: { operatorAuthority } });
    const tools = createCoreCodingTools({
      ...prepareCoreToolPolicy({ pluginExecutionAuthority: operatorAuthority }),
      codingRoot: root,
      containmentRoot: root,
      includeBaseCodingTools: true,
      shellTools: "disabled",
      execDefaults: {},
      processDefaults: {},
    });
    const read = tools.find((tool) => tool.name === "read")!;
    const reply = await read.execute("file", { path: result.staged.get(0)! });
    expect(reply.content).toContainEqual({ type: "text", text: "session" });
  }));

it("loads workspace-only images even when full tool access is stored", () =>
  withHome("vision-media-", async (home) => {
    const cfg = { tools: { fs: { workspaceOnly: true } } };
    const { ctx, workspaceDir } = await stage(
      home,
      { ...entry, permissionMode: "full" },
      { cfg, image: true },
    );
    const loaded = await detectAndLoadPromptImages({
      prompt: "Describe this image",
      model: { input: ["image"] },
      media: ctx.media,
      workspaceDir,
      workspaceOnly: true,
    });
    expect(loaded.images).toHaveLength(1);
  }));
