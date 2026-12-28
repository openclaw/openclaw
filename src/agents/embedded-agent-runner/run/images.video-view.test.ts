import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { stageSandboxMedia } from "../../../auto-reply/reply/stage-sandbox-media.js";
import {
  createSandboxMediaContexts,
  createSandboxMediaStageConfig,
  createSandboxWorkspacePreparation,
  withSandboxMediaTempHome,
} from "../../../auto-reply/stage-sandbox-media.test-harness.js";
import {
  applyRunHydrationSuppression,
  attachRuntimePromptMediaFacts,
  canonicalizePersistedUserMessageMedia,
} from "../../../media/media-facts.js";
import { sessionMediaLocalRoots } from "../../../media/session-media-local-roots.js";
import { getMediaDir } from "../../../media/store.js";
import {
  buildPersistedUserTurnMediaInputsFromFields,
  buildPersistedUserTurnMessage,
} from "../../../sessions/user-turn-transcript.message.js";
import { createHostSandboxFsBridge } from "../../test-helpers/host-sandbox-fs-bridge.js";
import { createVideoViewTool, prepareVideoView } from "../../tools/video-view-tool.js";
import { materializeProviderContext } from "./images.js";

const workspace = vi.hoisted(() => vi.fn());
// mock-isolation: staging owns a synthetic sandbox workspace without provisioning a real one.
vi.mock("../../sandbox/context.js", () => ({
  ensureSandboxWorkspaceForSession: workspace,
  prepareSandboxWorkspaceForSession: async (...args: unknown[]) =>
    createSandboxWorkspacePreparation(await workspace(...args)),
}));

// mock-isolation: these tests own reference offering and loading; FFmpeg must not run.
vi.mock("../../../media/video-view.js", () => ({
  readVideoPage: async (bytes: Buffer) => ({ metadata: { bytes: bytes.length }, frames: [] }),
}));

it.each([
  { url: "media://inbound/demo.mp4" },
  { url: "media://inbound/upload.mp4", hydrationSuppressed: true },
  { path: path.join(getMediaDir(), "inbound", "demo.mp4") },
])("offers a scoped video_view reference for %o", async (source) => {
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [{ kind: "video", ...source, contentType: "video/mp4" }],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(new AbortController().signal)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: new AbortController().signal,
  });
  expect(result.messages[0]?.content).toContainEqual({
    type: "text",
    text: expect.stringMatching(/video_view.*source_ref=/),
  });
});

it("does not offer suppressed history, quotes or unresolved uploads", async () => {
  const owner = new AbortController().signal;
  const video = {
    kind: "video" as const,
    url: "media://inbound/upload.mp4",
    hydrationSuppressed: true,
  };
  const turn = { role: "user" as const, content: "inspect", timestamp: 1 };
  const recorded = { mediaSourceRecorded: true, media: [video] };
  const history = { ...turn, __openclaw: recorded };
  const current = attachRuntimePromptMediaFacts({ ...history, timestamp: 2 }, [
    ...applyRunHydrationSuppression([video], [{ ...video, unresolvedThisTurn: true }]),
    { ...video, source: "quote" },
  ]);
  const result = await materializeProviderContext({
    context: {
      messages: [history, current],
      tools: [createVideoViewTool(owner)],
    },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

it.each(["written once", "rebuilt for a queued batch"])(
  "offers only the sender's own video after the record is reloaded: %s",
  async (route) => {
    const owner = new AbortController().signal;
    const tool = createVideoViewTool(owner);
    const own = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
    await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
    await writeFile(path.join(getMediaDir(), "inbound", "own.mp4"), own);
    await writeFile(
      path.join(getMediaDir(), "inbound", "quoted.mp4"),
      Buffer.concat([own, Buffer.alloc(8)]),
    );
    const upload = { kind: "video" as const, contentType: "video/mp4" };
    let written = buildPersistedUserTurnMessage({
      text: "inspect",
      media: [
        { ...upload, url: "media://inbound/own.mp4" },
        { ...upload, url: "media://inbound/quoted.mp4", source: "quote" },
      ],
    });
    if (route === "rebuilt for a queued batch") {
      written = buildPersistedUserTurnMessage({
        text: "inspect",
        media: buildPersistedUserTurnMediaInputsFromFields(written),
      });
    }
    const result = await materializeProviderContext({
      context: {
        // The store rewrites media before serializing, so reload what it would keep.
        messages: [
          structuredClone(canonicalizePersistedUserMessageMedia(written).message) as never,
        ],
        tools: [tool],
      },
      workspaceDir: process.cwd(),
      supportsNativeVideo: false,
      videoViewOwner: owner,
    });
    expect(JSON.stringify(result.messages).match(/source_ref=/g)).toHaveLength(1);
    const source_ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(result.messages))?.[1];
    await expect(tool.execute("survivor", { source_ref })).resolves.toMatchObject({
      details: { bytes: own.length },
    });
  },
);

it("does not offer an older record that never kept quote provenance", async () => {
  const owner = new AbortController().signal;
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: { media: [{ kind: "video", url: "media://inbound/older.mp4" }] },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(owner)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

it("cancels a staged sandbox read that Stop interrupts", () =>
  withSandboxMediaTempHome("stopped-video-", async (home) => {
    const root = path.join(home, "sandbox");
    await mkdir(path.join(root, "media", "inbound"), { recursive: true });
    await writeFile(path.join(root, "media", "inbound", "slow.mp4"), Buffer.alloc(8));
    const stop = new AbortController();
    let readSignal: AbortSignal | undefined;
    const inspection = inspectAttachment(
      {
        kind: "video",
        path: "media/inbound/slow.mp4",
        url: "media://inbound/slow.mp4",
        workspaceDir: root,
        staged: true,
        contentType: "video/mp4",
      },
      {
        workspaceDir: root,
        workspaceOnly: true,
        sandbox: {
          root,
          bridge: {
            ...createHostSandboxFsBridge(root),
            readFile: ({ signal }) =>
              new Promise<Buffer>((resolve, reject) => {
                readSignal = signal;
                signal?.addEventListener("abort", () => reject(signal.reason as Error));
                stop.abort(new Error("Stopped by user"));
                // Without the signal the read only ends when the bridge settles by itself.
                if (!signal) {
                  resolve(Buffer.alloc(8));
                }
              }),
          },
        },
      },
      stop.signal,
    );
    await expect(inspection).resolves.toBe("Stopped by user");
    expect(readSignal?.aborted).toBe(true);
  }));

it("rejects paths, foreign and expired references without reading any bytes", async () => {
  const owner = new AbortController();
  const tool = createVideoViewTool(owner.signal);
  const view = prepareVideoView(owner.signal, false);
  let reads = 0;
  const offered = view.offer("media://inbound/clip.mp4", async () => {
    reads++;
    return Buffer.alloc(0);
  });
  const source_ref = offered.text.split("source_ref=")[1]?.split(".")[0];
  expect(source_ref).toBeTruthy();
  await expect(tool.execute("one", { source_ref: "/tmp/demo.mp4" })).rejects.toThrow(
    "Unknown video",
  );
  await expect(
    createVideoViewTool(new AbortController().signal).execute("two", { source_ref }),
  ).rejects.toThrow("Unknown video");
  prepareVideoView(owner.signal, false);
  await expect(tool.execute("three", { source_ref })).rejects.toThrow("Unknown video");
  expect(reads).toBe(0);
});

it("does not offer arbitrary paths or remote URLs", async () => {
  const owner = new AbortController().signal;
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [
        { kind: "video", path: "/tmp/private.mp4" },
        { kind: "video", url: "https://example.invalid/movie.mp4" },
      ],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(owner)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

it("reads the attachment after the model request that offered it has closed", async () => {
  // A bare ftyp box is enough for the loader to classify the file as MP4.
  const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
  await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
  await writeFile(path.join(getMediaDir(), "inbound", "later.mp4"), clip);
  const owner = new AbortController().signal;
  const tool = createVideoViewTool(owner);
  const request = new AbortController();
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [{ kind: "video", url: "media://inbound/later.mp4", contentType: "video/mp4" }],
    },
  };
  const result = await materializeProviderContext({
    context: {
      messages: [message],
      tools: [tool],
    },
    signal: request.signal,
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  const source_ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(result.messages))?.[1];
  request.abort(new Error("Model response closed"));
  await expect(tool.execute("later", { source_ref })).resolves.toMatchObject({
    details: { bytes: clip.length },
  });
});

it.each([true, false])(
  "keeps native video when its support is unstated (video_view offered: %s)",
  async (withTool) => {
    const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
    await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
    await writeFile(path.join(getMediaDir(), "inbound", "native.mp4"), clip);
    const owner = new AbortController().signal;
    const message = {
      role: "user" as const,
      content: "inspect",
      timestamp: 1,
      __openclaw: {
        mediaSourceRecorded: true,
        media: [{ kind: "video", url: "media://inbound/native.mp4", contentType: "video/mp4" }],
      },
    };
    const result = await materializeProviderContext({
      context: {
        messages: [message],
        tools: withTool ? [createVideoViewTool(owner)] : [],
      },
      workspaceDir: process.cwd(),
      videoViewOwner: owner,
    });
    expect(result.messages[0]?.content).toContainEqual(
      withTool
        ? { type: "text", text: expect.stringMatching(/video_view.*source_ref=/) }
        : expect.objectContaining({ type: "video", data: clip.toString("base64") }),
    );
  },
);

it.each([
  { scope: "sandbox" },
  { scope: "host" },
  { scope: "workspace" },
  { scope: "sandbox", hydrationSuppressed: true },
])("offers a channel video after staging it: %o", ({ scope, hydrationSuppressed }) =>
  withSandboxMediaTempHome("staged-video-", async (home) => {
    const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
    const source = path.join(getMediaDir(), "inbound", "channel.mp4");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, clip);
    const workspaceDir = path.join(home, "workspace");
    const sandboxRoot = path.join(home, "sandbox");
    const root = scope === "sandbox" ? sandboxRoot : workspaceDir;
    workspace.mockResolvedValue(
      scope === "sandbox" ? { workspaceDir: sandboxRoot, containerWorkdir: "/work" } : null,
    );
    const fixture = createSandboxMediaContexts(source);
    fixture.ctx.media = [{ path: source, url: source, contentType: "video/mp4" }];
    const cfg = createSandboxMediaStageConfig(home);
    if (scope === "workspace") {
      cfg.tools = { fs: { workspaceOnly: true } };
    }
    const { staged } = await stageSandboxMedia({
      ...fixture,
      cfg,
      sessionKey: "agent:main:main",
      workspaceDir,
    });
    expect(staged.size).toBe(1);
    const media = [{ ...fixture.ctx.media![0]!, hydrationSuppressed }];
    expect(media[0]).toMatchObject({ staged: true, url: "media://inbound/channel.mp4" });
    const owner = new AbortController().signal;
    const tool = createVideoViewTool(owner);
    const result = await materializeProviderContext({
      context: {
        messages: [buildPersistedUserTurnMessage({ text: "inspect", media }) as never],
        tools: [tool],
      },
      workspaceDir: root,
      workspaceOnly: scope !== "host",
      localRoots:
        scope === "host" ? sessionMediaLocalRoots({ sessionWorkspaceDir: root }) : undefined,
      sandbox: scope === "sandbox" ? { root, bridge: createHostSandboxFsBridge(root) } : undefined,
      supportsNativeVideo: false,
      videoViewOwner: owner,
    });
    const source_ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(result.messages))?.[1];
    expect(source_ref).toBeTruthy();
    await expect(tool.execute("staged", { source_ref })).resolves.toMatchObject({
      details: { bytes: clip.length },
    });
  }),
);

it.each([
  { scope: "sandbox", kept: false },
  { scope: "host", kept: false },
  { scope: "workspace", kept: false },
  { scope: "sandbox", kept: true },
  { scope: "host", kept: true },
  { scope: "workspace", kept: true },
])(
  "offers an earlier channel video only while its staged copy is readable: %o",
  ({ scope, kept }) =>
    withSandboxMediaTempHome("aged-video-", async (home) => {
      const clip = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
      const source = path.join(getMediaDir(), "inbound", "aged.mp4");
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, clip);
      const workspaceDir = path.join(home, "workspace");
      const sandboxRoot = path.join(home, "sandbox");
      const root = scope === "sandbox" ? sandboxRoot : workspaceDir;
      workspace.mockResolvedValue(
        scope === "sandbox" ? { workspaceDir: sandboxRoot, containerWorkdir: "/work" } : null,
      );
      const fixture = createSandboxMediaContexts(source);
      fixture.ctx.media = [{ path: source, url: source, contentType: "video/mp4" }];
      const cfg = createSandboxMediaStageConfig(home);
      if (scope === "workspace") {
        cfg.tools = { fs: { workspaceOnly: true } };
      }
      await stageSandboxMedia({ ...fixture, cfg, sessionKey: "agent:main:main", workspaceDir });
      const media = [{ ...fixture.ctx.media![0]! }];
      expect(media[0]).toMatchObject({ staged: true, url: "media://inbound/aged.mp4" });
      if (!kept) {
        await rm(path.resolve(root, media[0]!.path!));
      }
      const owner = new AbortController().signal;
      const tool = createVideoViewTool(owner);
      const result = await materializeProviderContext({
        context: {
          messages: [
            buildPersistedUserTurnMessage({ text: "inspect", media }) as never,
            { role: "user", content: "what happens at the end?", timestamp: 2 },
          ],
          tools: [tool],
        },
        workspaceDir: root,
        workspaceOnly: scope !== "host",
        localRoots:
          scope === "host" ? sessionMediaLocalRoots({ sessionWorkspaceDir: root }) : undefined,
        sandbox:
          scope === "sandbox" ? { root, bridge: createHostSandboxFsBridge(root) } : undefined,
        supportsNativeVideo: false,
        videoViewOwner: owner,
      });
      const projected = JSON.stringify(result.messages);
      const source_ref = /source_ref=([0-9a-f]+)/.exec(projected)?.[1];
      if (!kept) {
        expect(source_ref).toBeUndefined();
        expect(projected).toContain("(video omitted: source unavailable)");
        return;
      }
      await expect(tool.execute("aged", { source_ref })).resolves.toMatchObject({
        details: { bytes: clip.length },
      });
    }),
);

it("does not offer a staged file that has no managed identity", async () => {
  const owner = new AbortController().signal;
  const message = {
    role: "user" as const,
    content: "inspect",
    timestamp: 1,
    __openclaw: {
      mediaSourceRecorded: true,
      media: [
        { kind: "video", path: "media/inbound/a.mp4", workspaceDir: "/tmp/w", staged: true },
        {
          kind: "video",
          path: "media/inbound/b.mp4",
          url: "media/inbound/b.mp4",
          workspaceDir: "/tmp/w",
          staged: true,
        },
      ],
    },
  };
  const result = await materializeProviderContext({
    context: { messages: [message], tools: [createVideoViewTool(owner)] },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
  });
  expect(JSON.stringify(result.messages)).not.toContain("source_ref=");
});

const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const reattach = /is unavailable\. It may have expired.*attach the video again/;
const oversized = /limited to 16 MiB\. Attach a shorter or smaller copy/;
const oversizedClip = () => {
  const clip = Buffer.alloc(MAX_VIDEO_BYTES + 1);
  Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex").copy(clip);
  return clip;
};

async function inspectAttachment(
  media: Record<string, unknown>,
  options: Partial<Parameters<typeof materializeProviderContext>[0]> = {},
  stop?: AbortSignal,
) {
  const owner = new AbortController().signal;
  const tool = createVideoViewTool(owner);
  const result = await materializeProviderContext({
    context: {
      messages: [
        {
          role: "user",
          content: "inspect",
          timestamp: 1,
          __openclaw: { mediaSourceRecorded: true, media: [media] },
        } as never,
      ],
      tools: [tool],
    },
    workspaceDir: process.cwd(),
    supportsNativeVideo: false,
    videoViewOwner: owner,
    ...options,
  });
  const source_ref = /source_ref=([0-9a-f]+)/.exec(JSON.stringify(result.messages))?.[1];
  expect(source_ref).toBeTruthy();
  return await tool.execute("inspect", { source_ref }, stop).then(
    () => "read",
    (error: unknown) => (error as Error).message,
  );
}

it.each([
  { url: "media://inbound/expired.mp4" },
  { path: path.join(getMediaDir(), "inbound", "expired.mp4") },
])("asks to reattach a video that is gone: %o", async (source) => {
  const message = await inspectAttachment({ kind: "video", ...source, contentType: "video/mp4" });
  expect(message).toMatch(reattach);
  expect(message).not.toContain("MiB");
});

it.each(["media-uri", "path"])("gives size advice for an oversized %s upload", async (form) => {
  await mkdir(path.join(getMediaDir(), "inbound"), { recursive: true });
  const file = path.join(getMediaDir(), "inbound", "oversized.mp4");
  await writeFile(file, oversizedClip());
  const source = form === "path" ? { path: file } : { url: "media://inbound/oversized.mp4" };
  await expect(
    inspectAttachment({ kind: "video", ...source, contentType: "video/mp4" }),
  ).resolves.toMatch(oversized);
});

// The local sandbox bridge refuses with a RangeError; other bridges may return the whole file.
it.each([
  { bridge: "refuses", expected: oversized },
  { bridge: "returns everything", expected: oversized },
  { bridge: "lost the file", expected: reattach },
])("explains a sandbox read when the bridge $bridge", ({ bridge, expected }) =>
  withSandboxMediaTempHome("sandbox-video-", async (home) => {
    const root = path.join(home, "sandbox");
    await mkdir(path.join(root, "media", "inbound"), { recursive: true });
    if (bridge !== "lost the file") {
      await writeFile(path.join(root, "media", "inbound", "big.mp4"), oversizedClip());
    }
    const host = createHostSandboxFsBridge(root);
    const message = await inspectAttachment(
      {
        kind: "video",
        path: "media/inbound/big.mp4",
        url: "media://inbound/big.mp4",
        workspaceDir: root,
        staged: true,
        contentType: "video/mp4",
      },
      {
        workspaceDir: root,
        workspaceOnly: true,
        sandbox: {
          root,
          bridge:
            bridge === "refuses"
              ? {
                  ...host,
                  readFile: async () => {
                    throw new RangeError(`File exceeds ${MAX_VIDEO_BYTES} bytes`);
                  },
                }
              : host,
        },
      },
    );
    expect(message).toMatch(expected);
  }),
);
