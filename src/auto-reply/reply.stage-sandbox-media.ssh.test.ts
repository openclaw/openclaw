import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { materializeProviderContext } from "../agents/embedded-agent-runner/run/images.js";
import { createSandbox } from "../agents/sandbox/fs-bridge.test-helpers.js";
import { createRemoteShellSandboxFsBridge } from "../agents/sandbox/remote-fs-bridge.js";
import { createLocalRemoteShellScriptRunner } from "../agents/sandbox/remote-fs-bridge.test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  attachmentParams,
  prepareAttachmentFixture,
} from "../gateway/server-methods/chat-send-attachments.test-support.js";
import {
  createMediaAttachmentCache,
  normalizeMediaAttachments,
} from "../media-understanding/runner.attachments.js";
import { hasStagedMediaFacts } from "../media/media-facts.js";
import type * as ProcessExec from "../process/exec.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { buildInboundMediaNoteProjection } from "./media-note.js";
import { stageReplyMedia } from "./reply/stage-reply-media.js";
import { stageSandboxMedia } from "./reply/stage-sandbox-media.js";
import {
  createSandboxMediaContexts,
  withSandboxMediaTempHome,
} from "./stage-sandbox-media.test-harness.js";

const sandboxMocks = vi.hoisted(() => ({
  resolveSandboxContext: vi.fn(),
  prepareSandboxWorkspaceForSession: vi.fn(),
}));
vi.mock("../agents/sandbox/context.js", () => sandboxMocks);
vi.mock("../infra/device-identity-async.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-identity-async.js")>()),
  loadChatRequestIdentityKeyAsync: vi.fn(async () => Buffer.alloc(32, 7)),
}));
const remoteSourceMocks = vi.hoisted(() => ({
  runCommandWithTimeout: vi.fn(),
}));
// mock-isolation: SSH staging uses synthetic remote roots without reading account state.
vi.mock("../media/channel-inbound-roots.js", () => ({
  resolveChannelRemoteInboundAttachmentRoots: () => ["/remote/inbound"],
}));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessExec>()),
  runCommandWithTimeout: remoteSourceMocks.runCommandWithTimeout,
}));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function sshBridge(
  localWorkspace: string,
  remoteWorkspace: string,
  workspaceAccess: "rw" | "ro" | "none" = "rw",
) {
  return createRemoteShellSandboxFsBridge({
    sandbox: createSandbox({
      workspaceDir: localWorkspace,
      agentWorkspaceDir: localWorkspace,
      workspaceAccess,
      containerWorkdir: remoteWorkspace,
    }),
    runtime: {
      remoteWorkspaceDir: remoteWorkspace,
      remoteAgentWorkspaceDir: remoteWorkspace,
      runRemoteShellScript: createLocalRemoteShellScriptRunner(),
    },
  });
}

it.each(["local", "sandbox", "ssh"] as const)(
  "keeps native recordings in managed storage while staging ordinary WAVs (%s)",
  (target) =>
    withSandboxMediaTempHome("openclaw-recording-", async (home) => {
      const workspaceDir = path.join(home, "workspace");
      const root =
        target === "local" ? workspaceDir : await fs.realpath(tempDirs.make("recording-"));
      await fs.mkdir(workspaceDir);
      const bridge = target === "ssh" ? sshBridge(workspaceDir, root) : undefined;
      sandboxMocks.resolveSandboxContext
        .mockReset()
        .mockResolvedValue({ workspaceDir, fsBridge: bridge });
      sandboxMocks.prepareSandboxWorkspaceForSession
        .mockReset()
        .mockResolvedValue(
          target === "sandbox"
            ? { workspace: { workspaceDir: root }, assertCurrent() {}, [Symbol.dispose]() {} }
            : null,
        );
      const inbound = path.join(home, ".openclaw", "media", "inbound");
      await fs.mkdir(inbound, { recursive: true });
      const bytes = Buffer.from(
        "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
        "hex",
      );
      const clip = {
        path: path.join(inbound, "clip.wav"),
        url: "media://inbound/clip.wav",
        contentType: "audio/wav",
        nativeAudio: true as const,
      };
      await fs.writeFile(clip.path, bytes);
      const contexts = createSandboxMediaContexts(clip.path);
      const { ctx } = contexts;
      const sessionCtx = target === "ssh" ? ctx : contexts.sessionCtx;
      const stage = () =>
        stageReplyMedia({
          ctx,
          sessionCtx,
          workspaceDir,
          agentId: "main",
          sessionKey: "agent:main:chat",
          cfg: bridge ? { agents: { defaults: { sandbox: { backend: "ssh" } } } } : {},
          run: { admittedSessionSettings: { permissionMode: "workspace" } },
        });
      ctx.media = sessionCtx.media = [{ ...clip }];
      expect((await stage()).staged.size).toBe(0);
      expect(await fs.readdir(root)).toEqual([]);
      expect(sandboxMocks.resolveSandboxContext).not.toHaveBeenCalled();
      expect(sandboxMocks.prepareSandboxWorkspaceForSession).not.toHaveBeenCalled();
      const projection = buildInboundMediaNoteProjection(ctx);
      expect(projection.text).toBeUndefined();
      expect(projection.media[0]).toMatchObject(clip);
      const message = buildPersistedUserTurnMessage({ text: "", media: projection.media });
      const provider = await materializeProviderContext({
        context: { messages: [message] },
        workspaceDir,
        workspaceOnly: true,
        sandbox: bridge ? { root: workspaceDir, bridge } : undefined,
        supportsNativeAudio: true,
      });
      expect(provider.messages[0]?.content).toEqual([
        { type: "audio", data: bytes.toString("base64"), mimeType: "audio/wav" },
      ]);

      const voice = {
        path: path.join(inbound, "voice.wav"),
        url: "media://inbound/voice.wav",
        contentType: "audio/wav",
      };
      await fs.writeFile(voice.path, "ordinary voice");
      ctx.media = sessionCtx.media = [{ ...clip }, voice];
      const { staged } = await stage();
      expect([...staged.keys()]).toEqual([1]);
      const dest = path.resolve(root, staged.get(1)!);
      expect(await fs.readFile(dest, "utf8")).toBe("ordinary voice");
      expect((await fs.readdir(path.dirname(dest))).toSorted()).toEqual([
        ".gitignore",
        path.basename(dest),
      ]);
      expect(ctx.media[0]).toMatchObject(clip);
      expect(ctx.media[0]?.staged).toBeUndefined();
      expect(ctx.media[0]?.workspaceDir).toBeUndefined();
      expect(sessionCtx.media).toEqual(ctx.media);
      expect(ctx.media[1]?.path).toBe(staged.get(1));
      expect(hasStagedMediaFacts(ctx.media)).toBe(true);
      const mixed = buildInboundMediaNoteProjection(ctx);
      expect(mixed.mediaIndexes).toEqual([0, 1]);
      expect(mixed.text).not.toContain("clip.wav");
      expect(mixed.text).toContain("voice.wav");
    }),
);

it.each([
  ["rw", "local"],
  ["none", "local"],
  ["ro", "local"],
  ["rw", "scp"],
  ["rw", "upload"],
] as const)("keeps workspaceAccess=%s input readable from %s", (workspaceAccess, sourceKind) =>
  withSandboxMediaTempHome("openclaw-ssh-media-", async (home) => {
    const localWorkspace = path.join(home, "gateway-workspace");
    const remoteWorkspace = await fs.realpath(tempDirs.make("ssh-media-"));
    const readRemote = (file: string) => fs.readFile(path.join(remoteWorkspace, file), "utf8");
    await fs.mkdir(localWorkspace, { recursive: true });
    await fs.writeFile(path.join(remoteWorkspace, "seeded.txt"), "first turn");
    const bridge = sshBridge(localWorkspace, remoteWorkspace, workspaceAccess);
    const workspace = { workspaceDir: localWorkspace };
    sandboxMocks.resolveSandboxContext
      .mockReset()
      .mockResolvedValue({ ...workspace, fsBridge: bridge });
    sandboxMocks.prepareSandboxWorkspaceForSession.mockReset().mockResolvedValue({
      workspace,
      assertCurrent() {},
      [Symbol.dispose]() {},
    });

    const inboundDir = path.join(home, ".openclaw", "media", "inbound");
    await fs.mkdir(inboundDir, { recursive: true });
    const source =
      sourceKind === "scp" ? "/remote/inbound/photo.txt" : path.join(inboundDir, "photo.txt");
    const payload = Buffer.from("second-turn document");
    let downloadedPath: string | undefined;
    if (sourceKind === "scp") {
      remoteSourceMocks.runCommandWithTimeout.mockReset().mockImplementation(async (args) => {
        downloadedPath = args.at(-1);
        await fs.writeFile(downloadedPath!, payload);
        return { code: 0, stdout: "", stderr: "" };
      });
    } else {
      await fs.writeFile(source, payload);
    }
    const { ctx, sessionCtx } = createSandboxMediaContexts(source);
    if (sourceKind === "scp") {
      ctx.MediaRemoteHost = "test@source-host";
      sessionCtx.MediaRemoteHost = ctx.MediaRemoteHost;
    }
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: localWorkspace, sandbox: { backend: "ssh" } } },
    };

    if (sourceKind === "upload") {
      const { result: prepared } = await prepareAttachmentFixture({
        params: attachmentParams("ssh-upload", "photo.txt", payload, {
          sessionKey: "agent:main:chat",
          message: "Read this document",
        }),
        session: { cfg },
        context: {},
      });
      assert(prepared.ok, "attachment preparation failed");
      ctx.media = prepared.value.mediaPathOffloads;
      sessionCtx.media = ctx.media;
    }
    await stageSandboxMedia({
      ctx,
      sessionCtx,
      cfg,
      sessionKey: "agent:main:chat",
      workspaceDir: localWorkspace,
    });

    expect(await readRemote("seeded.txt")).toBe("first turn");
    if (workspaceAccess === "ro") {
      expect(ctx.media?.[0]?.path).toBe(source);
      expect(await fs.readdir(remoteWorkspace)).toEqual(["seeded.txt"]);
      expect(await fs.readdir(localWorkspace)).toEqual([]);
      return;
    }
    const staged = ctx.media?.[0]?.path;
    expect(staged).toMatch(/^media\/inbound\/openclaw-staged-[\da-f-]+\/input-.*\.txt$/u);
    expect(sessionCtx.media?.[0]?.path).toBe(staged);
    expect(await bridge.readFile({ filePath: staged! })).toEqual(payload);
    expect(await readRemote(path.join(path.dirname(staged!), ".gitignore"))).toContain(
      "Raw task inputs remain private",
    );
    expect(await fs.readdir(localWorkspace)).toEqual([]);
    const cache = createMediaAttachmentCache(normalizeMediaAttachments(ctx), {
      localPathRoots: [inboundDir, localWorkspace],
      includeDefaultLocalPathRoots: false,
    });
    try {
      const original = await cache.getBuffer({
        attachmentIndex: 0,
        maxBytes: 1024,
        timeoutMs: 1000,
      });
      expect(original.buffer).toEqual(payload);
    } finally {
      await cache.cleanup();
    }
    if (downloadedPath) {
      await expect(fs.stat(downloadedPath)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }),
);

it("runs an SSH sandbox turn with a note for a file already over the staging limit", () =>
  withSandboxMediaTempHome("openclaw-ssh-media-", async (home) => {
    const localWorkspace = path.join(home, "gateway-workspace");
    const remoteWorkspace = await fs.realpath(tempDirs.make("ssh-media-"));
    await fs.mkdir(localWorkspace, { recursive: true });
    const bridge = sshBridge(localWorkspace, remoteWorkspace);
    sandboxMocks.resolveSandboxContext
      .mockReset()
      .mockResolvedValue({ workspaceDir: localWorkspace, fsBridge: bridge });
    const inboundDir = path.join(home, ".openclaw", "media", "inbound");
    await fs.mkdir(inboundDir, { recursive: true });
    const source = path.join(inboundDir, "report.zip");
    await fs.writeFile(source, "");
    await fs.truncate(source, 60 * 1024 * 1024);
    const { ctx, sessionCtx } = createSandboxMediaContexts(source);
    ctx.media = [
      { path: source, url: "media://inbound/report.zip", contentType: "application/zip" },
    ];
    sessionCtx.media = ctx.media;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await stageSandboxMedia({
      ctx,
      sessionCtx,
      cfg: { agents: { defaults: { workspace: localWorkspace, sandbox: { backend: "ssh" } } } },
      sessionKey: "agent:main:chat",
      workspaceDir: localWorkspace,
    });
    warn.mockRestore();
    expect(result.staged.size).toBe(0);
    expect(sessionCtx.ChannelPromptContext).toEqual([
      "[media unavailable: report.zip (60MB) is larger than the 50MB limit for files copied to a remote workspace; an operator can raise agents.defaults.mediaMaxMb]",
    ]);
    expect(await fs.readdir(remoteWorkspace)).toEqual([]);
  }));
