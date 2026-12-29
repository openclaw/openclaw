import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RastermillUnavailableError } from "rastermill";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSolidPngBuffer,
  createNoisyPngBuffer,
} from "../../../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { buildInboundMediaNoteProjection } from "../../../auto-reply/media-note.js";
import { resolvePreferredOpenClawTmpDir } from "../../../infra/tmp-openclaw-dir.js";
import type { UserMessage } from "../../../llm/types.js";
import * as imageOps from "../../../media/image-ops.js";
import * as mediaLocalRoots from "../../../media/local-roots.js";
import {
  type MediaFact,
  attachRuntimePromptMediaFacts,
  readRuntimePromptMediaFacts,
} from "../../../media/media-facts.js";
import {
  readInboundImageDerivative,
  writeInboundImageDerivative,
} from "../../../media/store.image-derivatives.js";
import * as webMedia from "../../../media/web-media.js";
import {
  buildPersistedUserTurnMessage,
  mergePreparedUserTurnMessageForRuntime,
} from "../../../sessions/user-turn-transcript.js";
import { captureEnv, setTestEnvValue } from "../../../test-utils/env.js";
import type { AgentMessage } from "../../runtime/index.js";
import { convertToLlm } from "../../sessions/messages.js";
import { createHostSandboxFsBridge } from "../../test-helpers/host-sandbox-fs-bridge.js";
import { createUnsafeMountedSandbox } from "../../test-helpers/unsafe-mounted-sandbox.js";
import { log } from "../logger.js";
import { describedImageUnderstanding } from "./image-description.test-support.js";
import {
  buildPromptImageFailureNotice,
  materializeProviderContext,
  detectAndLoadPromptImages,
  detectImageReferences,
  hydratePromptMediaMessages,
} from "./images.js";
import { promptImageSessionKey } from "./prompt-image-decisions.js";
import type { MediaImageLayout } from "./prompt-image-metadata.js";
import { prepareEmbeddedAttemptPromptExecution } from "./prompt-image-preparation.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let envSnapshot: ReturnType<typeof captureEnv>;
beforeEach(() => {
  envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
});
afterEach(() => {
  envSnapshot.restore();
  vi.restoreAllMocks();
});
const TINY_GIF_BUFFER = Buffer.from([
  71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 0, 0, 0, 0, 255, 255, 255, 33, 249, 4, 1, 0, 0, 0, 0,
  44, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 68, 1, 0, 59,
]);

function pngImage() {
  return { type: "image" as const, data: TINY_PNG_BASE64, mimeType: "image/png" };
}
function gifImage() {
  return {
    type: "image" as const,
    data: TINY_GIF_BUFFER.toString("base64"),
    mimeType: "image/gif",
  };
}
type ImageOptions = Parameters<typeof detectAndLoadPromptImages>[0];
function loadImages(options: Omit<ImageOptions, "model"> & Partial<Pick<ImageOptions, "model">>) {
  return detectAndLoadPromptImages({ model: { input: ["text", "image"] }, ...options });
}

describe("prompt image preparation", () => {
  it.each([false, true])("skips filesystem roots for inline=%s input", async (inline) => {
    const roots = vi.spyOn(mediaLocalRoots, "getAgentScopedMediaLocalRoots");
    const images = inline ? [pngImage()] : [];
    const result = await prepareEmbeddedAttemptPromptExecution({
      attempt: { workspaceDir: "/workspace", model: { input: ["text", "image"] }, images },
      mediaOwnerAgentId: "main",
      effectiveFsWorkspaceOnly: false,
      effectiveWorkspace: "/workspace",
      prompt: "Describe this turn",
      skipPromptSubmission: false,
    });
    expect(result.images).toEqual(images);
    expect(roots).not.toHaveBeenCalled();
  });

  it("resolves roots once for several files and still rejects a file outside them", async () => {
    const workspaceDir = tempDirs.make("openclaw-prompt-images-");
    const deniedDir = tempDirs.make("openclaw-prompt-denied-");
    const paths = [
      path.join(workspaceDir, "one.png"),
      path.join(workspaceDir, "two.png"),
      path.join(deniedDir, "denied.png"),
    ];
    await Promise.all(paths.map((file) => writePng(file)));
    const roots = vi.spyOn(mediaLocalRoots, "getAgentScopedMediaLocalRoots");
    const result = await prepareEmbeddedAttemptPromptExecution({
      attempt: {
        workspaceDir,
        model: { input: ["text", "image"] },
        config: { agents: { entries: { main: { workspace: workspaceDir } } } },
      },
      mediaOwnerAgentId: "main",
      effectiveFsWorkspaceOnly: false,
      effectiveWorkspace: workspaceDir,
      prompt: paths.join(" "),
      skipPromptSubmission: false,
    });
    expect(result.loadedCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(result.images).toHaveLength(2);
    expect(roots).toHaveBeenCalledOnce();
  });
});

async function imageWorkspace(files: Record<string, Uint8Array | undefined>) {
  const dir = tempDirs.make("openclaw-images-");
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data ?? Buffer.from(TINY_PNG_BASE64, "base64"));
  }
  return dir;
}

async function pngFile(name = "photo.png") {
  const workspaceDir = await imageWorkspace({ [name]: undefined });
  return { workspaceDir, imagePath: path.join(workspaceDir, name) };
}

function hydrate(messages: AgentMessage[], workspaceDir: string) {
  return hydratePromptMediaMessages(messages, {
    workspaceDir,
    model: { input: ["text", "image"] },
    workspaceOnly: true,
  });
}
function persistedMedia(text: string, paths: string[]) {
  return buildPersistedUserTurnMessage({
    text,
    media: paths.map((file, index) => ({
      path: file,
      contentType: index === 0 || paths[0] === file ? "image/png" : "image/gif",
    })),
    mediaImageLayout: {
      slots: [
        { kind: "offloaded", factIndex: 0 },
        { kind: "inline", factIndex: 1 },
      ],
    },
  });
}
function restoredMedia(
  runtimeMessage: AgentMessage,
  preparedMessage: ReturnType<typeof persistedMedia>,
) {
  const serialized = JSON.stringify(
    mergePreparedUserTurnMessageForRuntime({ runtimeMessage, preparedMessage }),
  );
  return JSON.parse(serialized) as AgentMessage;
}

function writePng(file: string) {
  return fs.writeFile(file, Buffer.from(TINY_PNG_BASE64, "base64"));
}

function pathRef(raw: string, resolved = raw) {
  return { raw, type: "path", resolved };
}

describe("detectImageReferences", () => {
  const stale = path.join(resolvePreferredOpenClawTmpDir(), "openclaw-cli-images", "stale.jpg");
  it.each([
    [
      "~/Pictures/vacation.png",
      path.join(process.env.HOME ?? os.homedir(), "Pictures/vacation.png"),
      false,
    ],
    ["/workspace/openclaw-cli-images/current.png", undefined, false],
    ["/path/image.png", undefined, true],
    [String.raw`C:\Users\Ada\Pictures\screenshot.png`, undefined, false],
  ] as const)("parses local reference %s", (raw, resolved, duplicate) => {
    expect(
      detectImageReferences(`See ${raw}${duplicate ? ` and ${raw} again` : ""}`),
    ).toStrictEqual([pathRef(raw, resolved ?? raw)]);
  });
  it.each([
    [
      "transcript cache paths",
      [
        '<system-reminder>Called the Read tool with {"file_path":"/Users/ada/.openclaw/workspace/.openclaw-cli-images/stale.png"}</system-reminder>\nCompare it with /Users/ada/Pictures/current.png',
      ],
      [pathRef("/Users/ada/Pictures/current.png")],
    ],
    [
      "temporary cache paths",
      [
        `Prior turn wrote ${stale}`,
        `[media attached: ${stale} (image/jpeg)]`,
        `Prior turn wrote ${path.join(os.tmpdir(), "openclaw", "openclaw-cli-images", "stale.jpg")}`,
        `Prior turn wrote ${path.join(os.tmpdir(), "openclaw-501", "openclaw-cli-images", "stale.jpg")}`,
      ],
      [],
    ],
    [
      "cache file URLs",
      [
        `Prior turn wrote ${pathToFileURL(path.join(os.tmpdir(), "openclaw", "openclaw-cli-images", "stale.png")).href}`,
      ],
      [],
    ],
    [
      "remote URLs",
      [
        "To send an image: MEDIA:https://example.com/image.jpg\nHere is my actual image: /path/to/real.png\nAlso https://cdn.mysite.com/img.jpg",
      ],
      [pathRef("/path/to/real.png")],
    ],
    ["remote-host file URLs", ["See file://attacker/share/evil.png"], []],
  ] satisfies Array<[string, string[], ReturnType<typeof pathRef>[]]>)(
    "filters %s",
    (_name, prompts, expected) => {
      for (const prompt of prompts) {
        expect(detectImageReferences(prompt)).toStrictEqual(expected);
      }
    },
  );

  it("does not leak parser state between calls", () => {
    expect(detectImageReferences("See /tmp/first.png")).toStrictEqual([pathRef("/tmp/first.png")]);
    expect(detectImageReferences("See /tmp/second.jpg")).toStrictEqual([
      pathRef("/tmp/second.jpg"),
    ]);
    const thirdPath = path.join(os.tmpdir(), "third.webp");
    const thirdUrl = pathToFileURL(thirdPath).href;
    expect(detectImageReferences(`See ${thirdUrl}`)).toStrictEqual([pathRef(thirdUrl, thirdPath)]);
    expect(detectImageReferences("See ./fourth.jpeg")).toStrictEqual([pathRef("./fourth.jpeg")]);
  });

  it("dedupe casing follows host filesystem conventions", () => {
    const prompt = "Look at /tmp/Image.png and /tmp/image.png";
    if (process.platform === "win32") {
      expect(detectImageReferences(prompt)).toStrictEqual([pathRef("/tmp/Image.png")]);
      return;
    }
    expect(detectImageReferences(prompt)).toStrictEqual([
      pathRef("/tmp/Image.png"),
      pathRef("/tmp/image.png"),
    ]);
  });

  it("keeps one reference for an image named by its path and its file URL", () => {
    const first = path.join(os.tmpdir(), "shot.png");
    const second = path.join(os.tmpdir(), "other.jpg");
    const firstUrl = pathToFileURL(first).href;
    const secondUrl = pathToFileURL(second).href;
    const prompt = `Describe these.\n${first}\n${firstUrl}\n${second}\n${secondUrl}`;
    expect(detectImageReferences(prompt)).toStrictEqual([
      pathRef(firstUrl, first),
      pathRef(secondUrl, second),
    ]);
  });
});

describe("detectAndLoadPromptImages", () => {
  it("loads a valid image after a path through a missing directory", async () => {
    const { workspaceDir, imagePath } = await pngFile();
    const missingPath = [workspaceDir, "missing", "..", path.basename(imagePath)].join(path.sep);
    const result = await loadImages({
      prompt: `${missingPath}\n${imagePath}`,
      workspaceDir,
      workspaceOnly: true,
    });
    expect(result.images).toContainEqual(pngImage());
  });

  it.each([
    ["non-vision input", ["text"], TINY_PNG_BASE64],
    ["invalid inline image", ["text", "image"], "not-valid-base64"],
  ] satisfies Array<[string, string[], string]>)("rejects %s", async (_name, input, data) => {
    const result = await loadImages({
      prompt: "describe the attached image",
      workspaceDir: "/tmp",
      model: { input },
      existingImages: [{ type: "image", data, mimeType: "image/png" }],
    });
    expect(result).toMatchObject({ detectedRefs: [], images: [] });
  });

  it("skips generated media-note refs already supplied inline", async () => {
    const { workspaceDir: stateDir, imagePath } = await pngFile();

    const result = await loadImages({
      prompt: "[media attached: ./photo.png (image/png)]\ndescribe it",
      media: [{ path: imagePath, contentType: "image/png" }],
      workspaceDir: stateDir,
      existingImages: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
      imageOrder: ["inline"],
      workspaceOnly: true,
    });

    expect(result.detectedRefs).toEqual([pathRef(imagePath)]);
    expect(result.loadedCount).toBe(0);
    expect(result.skippedCount).toBe(0);
    expect(result.images).toEqual([
      { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
    ]);
  });

  it("uses a described fact identity to suppress its generated media-note path", async () => {
    const { workspaceDir, imagePath } = await pngFile();

    const result = await loadImages({
      prompt: `[media attached: ${imagePath} (image/png)]`,
      media: buildInboundMediaNoteProjection({
        media: [{ path: imagePath, contentType: "image/png" }],
        MediaUnderstanding: describedImageUnderstanding(),
      }).media,
      workspaceDir,
    });

    expect(result.detectedRefs).toEqual([pathRef(imagePath)]);
    expect(result.loadedCount).toBe(0);
    expect(result.images).toEqual([]);
  });

  it("dedupes a relative fact projection against the fact workspace", async () => {
    const rootDir = await imageWorkspace({
      "staged/photo.png": undefined,
      "current/photo.png": TINY_GIF_BUFFER,
    });
    const stagedDir = path.join(rootDir, "staged");
    const currentDir = path.join(rootDir, "current");

    const result = await loadImages({
      prompt: "[media attached: ./photo.png (image/png)]",
      media: [{ path: "./photo.png", contentType: "image/png", workspaceDir: stagedDir }],
      workspaceDir: currentDir,
      localRoots: [stagedDir, currentDir],
    });

    expect(result.loadedCount).toBe(1);
    expect(result.images).toEqual([pngImage()]);
  });

  it.each([
    {
      label: "an explicitly omitted attachment",
      media: [{ contentType: "image/png" }, { contentType: "image/gif" }],
      layout: {
        slots: [
          { kind: "inline" as const, factIndex: 0 },
          { kind: "inline" as const, factIndex: 1 },
        ],
        suppressedFactIndexes: [0],
      },
      existingImages: [pngImage(), gifImage()],
      expectedImages: [gifImage()],
      expectedIndexes: [1],
    },
    {
      label: "hydration-suppressed steered inline facts",
      media: [
        { contentType: "image/png", hydrationSuppressed: true },
        { contentType: "image/gif", hydrationSuppressed: true },
      ],
      layout: {
        slots: [
          { kind: "inline" as const, factIndex: 0 },
          { kind: "inline" as const, factIndex: 1 },
        ],
        suppressedFactIndexes: [],
      },
      existingImages: [pngImage(), gifImage()],
      expectedImages: [pngImage(), gifImage()],
      expectedIndexes: [0, 1],
    },
    {
      label: "a hydration-suppressed offloaded fact with a missing source",
      media: [
        {
          path: "/tmp/openclaw-missing-steer-source.png",
          contentType: "image/png",
          hydrationSuppressed: true,
        },
      ],
      layout: {
        slots: [{ kind: "offloaded" as const, factIndex: 0 }],
        suppressedFactIndexes: [],
      },
      existingImages: [],
      expectedImages: [],
      expectedIndexes: [],
    },
  ])(
    "keeps inline fact indexes aligned with $label",
    async ({ media, layout, existingImages, expectedImages, expectedIndexes }) => {
      const result = await loadImages({
        prompt: "describe the remaining image",
        workspaceDir: "/tmp",
        existingImages,
        media,
        mediaImageLayout: layout,
      });
      expect(result.images).toEqual(expectedImages);
      expect(result.imageFactIndexes).toEqual(expectedIndexes);
      expect(result.failedMediaCount).toBe(0);
    },
  );

  it("classifies prompt and attachment refs while preserving mixed attachment order", async () => {
    const stateDir = await imageWorkspace({
      "media/inbound/att-b.gif": TINY_GIF_BUFFER,
      "media/inbound/prompt-ref.png": undefined,
      "prompt-b.png": undefined,
    });
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    const prompt =
      "compare [media attached: media://inbound/prompt-ref.png] and ./prompt-b.png\n[media attached: media://inbound/att-b.gif]";

    const result = await loadImages({
      prompt,
      media: [{ url: "media://inbound/att-b.gif", contentType: "image/gif" }],
      workspaceDir: stateDir,
      existingImages: [pngImage()],
      imageOrder: ["offloaded", "inline"],
      workspaceOnly: true,
    });

    expect(result.detectedRefs).toEqual([
      {
        raw: "media://inbound/att-b.gif",
        type: "media-uri",
        resolved: "media://inbound/att-b.gif",
      },
      pathRef("./prompt-b.png"),
    ]);
    expect(result.loadedCount).toBe(2);
    expect(result.images).toEqual([gifImage(), pngImage(), pngImage()]);
  });

  it("preserves an empty described-image slot in mixed attachment order", async () => {
    const mediaId = "remaining.gif";
    const stateDir = await imageWorkspace({
      [`media/inbound/${mediaId}`]: TINY_GIF_BUFFER,
    });
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    const inlineImage = pngImage();

    const result = await loadImages({
      prompt: "compare",
      media: [
        { kind: "image" },
        { kind: "image" },
        { url: `media://inbound/${mediaId}`, contentType: "image/gif" },
      ],
      workspaceDir: stateDir,
      existingImages: [inlineImage],
      imageOrder: ["offloaded", "inline", "offloaded"],
    });

    expect(result.images).toEqual([inlineImage, gifImage()]);
  });

  it("does not load an explicit prompt ref twice when the same fact owns it", async () => {
    const { workspaceDir } = await pngFile("same.png");

    const result = await loadImages({
      prompt: "Compare ./same.png",
      media: [{ path: "./same.png", contentType: "image/png", workspaceDir }],
      workspaceDir,
      workspaceOnly: true,
    });

    expect(result.detectedRefs).toEqual([pathRef("./same.png")]);
    expect(result.loadedCount).toBe(1);
    expect(result.images).toHaveLength(1);
  });

  it("blocks prompt image refs outside workspace when sandbox workspaceOnly is enabled", async () => {
    const stateDir = tempDirs.make("openclaw-native-image-sandbox-");
    const sandboxRoot = path.join(stateDir, "sandbox");
    const agentRoot = path.join(stateDir, "agent");
    await fs.mkdir(sandboxRoot, { recursive: true });
    await fs.mkdir(agentRoot, { recursive: true });
    const imageRef = "/agent/synthetic-private-image.png";
    await fs.writeFile(
      path.join(agentRoot, "synthetic-private-image.png"),
      Buffer.from(TINY_PNG_BASE64, "base64"),
    );
    const sandbox = createUnsafeMountedSandbox({ sandboxRoot, agentRoot });
    const bridge = sandbox.fsBridge;
    if (!bridge) {
      throw new Error("sandbox fs bridge missing");
    }

    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const localRoots = vi.fn(() => [agentRoot]);
    const result = await loadImages({
      prompt: `Inspect ${imageRef}`,
      workspaceDir: sandboxRoot,
      workspaceOnly: true,
      localRoots,
      sandbox: { root: sandbox.workspaceDir, bridge },
    });

    expect(result.detectedRefs).toHaveLength(1);
    expect(result).toMatchObject({ loadedCount: 0, skippedCount: 1, images: [] });
    expect(localRoots).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ["Native image: sandbox validation failed (reason=outside-workspace, pathClass=absolute)"],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-private-image");
  });

  it("loads managed inbound absolute paths when workspaceOnly is enabled", async () => {
    const stateDir = tempDirs.make("openclaw-native-image-managed-");
    const workspaceDir = path.join(stateDir, "workspace-agent");
    const inboundDir = path.join(stateDir, "media", "inbound");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(inboundDir, { recursive: true });
    const imagePath = path.join(inboundDir, "signal-replay.png");
    await writePng(imagePath);
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);

    const result = await loadImages({
      prompt: `Inspect ${imagePath}`,
      workspaceDir,
      workspaceOnly: true,
    });

    expect(result.detectedRefs).toHaveLength(1);
    expect(result.loadedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(result.images).toHaveLength(1);
  });

  it.each([
    {
      label: "a path outside the configured roots",
      fact: (dirs: { inside: string; outside: string }) => ({
        path: path.join(dirs.outside, "synthetic-private-denied.png"),
      }),
      options: (dirs: { inside: string }) => ({ localRoots: () => [dirs.inside] }),
      expected: "reason=path-not-allowed, ref=path",
    },
    {
      label: "a missing file inside the workspace",
      fact: (dirs: { inside: string }) => ({
        path: path.join(dirs.inside, "synthetic-private-missing.png"),
      }),
      options: () => ({ workspaceOnly: true }),
      expected: "reason=not-found, ref=path",
    },
    {
      label: "a managed reference that no longer resolves",
      fact: () => ({ url: "media://inbound/synthetic-private-gone.png" }),
      options: () => ({}),
      expected: "reason=invalid-path, ref=media-uri",
    },
  ])("logs why $label failed to load, without its path", async ({ fact, options, expected }) => {
    const stateDir = tempDirs.make("openclaw-native-image-reason-");
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    const inside = path.join(stateDir, "workspace-reason");
    const outside = tempDirs.make("openclaw-native-image-reason-outside-");
    await fs.mkdir(inside, { recursive: true });
    await writePng(path.join(outside, "synthetic-private-denied.png"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

    const result = await loadImages({
      prompt: "describe it",
      media: [{ ...fact({ inside, outside }), contentType: "image/png" }],
      workspaceDir: inside,
      ...options({ inside }),
    });

    expect(result).toMatchObject({ loadedCount: 0, failedMediaCount: 1, images: [] });
    expect(warn.mock.calls).toEqual([[`Native image: failed to load (${expected})`]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("synthetic-private");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(stateDir);
  });

  it("keeps the fact hydration size limit", async () => {
    const { workspaceDir, imagePath } = await pngFile("synthetic-private-attachment.png");

    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const result = await loadImages({
      prompt: "describe it",
      media: [{ path: imagePath, contentType: "image/png" }],
      workspaceDir,
      workspaceOnly: true,
      maxBytes: 1,
    });

    expect(result).toMatchObject({
      loadedCount: 1,
      failedMediaCount: 1,
      failedMediaReasons: ["image size limit exceeded"],
      skippedCount: 0,
      images: [],
    });
    expect(warn.mock.calls).toEqual([
      ["Native image: dropped 1 image(s) after sanitization (prompt:images)."],
    ]);
  });

  it("drops a header-valid truncated image and keeps a complete one", async () => {
    const workspaceDir = tempDirs.make("openclaw-truncated-image-");
    const png = createNoisyPngBuffer(64, 64);
    const truncatedPath = path.join(workspaceDir, "truncated.png");
    const validPath = path.join(workspaceDir, "valid.png");
    await fs.writeFile(truncatedPath, png.subarray(0, Math.floor(png.length / 2)));
    await fs.writeFile(validPath, png);

    const result = await loadImages({
      prompt: `Inspect ${truncatedPath} and ${validPath}`,
      workspaceDir,
      workspaceOnly: true,
    });

    expect(result.images.map((image) => image.data)).toEqual([png.toString("base64")]);
  });
});

describe("hydratePromptMediaMessages", () => {
  it("hydrates queued facts in attachment order without mutating cache-stable input", async () => {
    const mediaId = "queued.gif";
    const stateDir = await imageWorkspace({
      [`media/inbound/${mediaId}`]: TINY_GIF_BUFFER,
    });
    setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
    const inlineImage = pngImage();
    const message = attachRuntimePromptMediaFacts(
      { role: "user" as const, content: [{ type: "text" as const, text: "compare" }, inlineImage] },
      [{ url: `media://inbound/${mediaId}`, contentType: "image/gif" }],
      ["offloaded", "inline"],
    );
    const options = {
      workspaceDir: stateDir,
      model: { input: ["text", "image"] },
      workspaceOnly: true,
    };

    const runtimeMessage = message as unknown as AgentMessage;
    const first = await hydratePromptMediaMessages([runtimeMessage], options);
    const second = await hydratePromptMediaMessages([runtimeMessage], options);
    const firstContent = (first?.[0] as unknown as { content?: unknown })?.content;
    const secondContent = (second?.[0] as unknown as { content?: unknown })?.content;

    expect(firstContent).toEqual([{ type: "text", text: "compare" }, gifImage(), inlineImage]);
    expect(secondContent).toEqual(firstContent);
    expect(message.content).toEqual([{ type: "text", text: "compare" }, inlineImage]);
  });

  it("hydrates a fact-owned user message whose content is a string", async () => {
    const { workspaceDir, imagePath } = await pngFile("photo.png");
    const message = attachRuntimePromptMediaFacts(
      { role: "user" as const, content: "describe it" },
      [{ path: imagePath, contentType: "image/png" }],
    ) as unknown as AgentMessage;

    const result = await hydrate([message], workspaceDir);
    expect((result[0] as unknown as { content?: unknown }).content).toEqual([
      { type: "text", text: "describe it" },
      pngImage(),
    ]);
  });

  it.each(["runtime", "recorder"] as const)(
    "preserves offloaded-before-inline order across %s serialize and restore",
    async (owner) => {
      const workspaceDir = tempDirs.make("openclaw-replay-order-");
      const offloadedPath = path.join(workspaceDir, "offloaded.png");
      const inlinePath = path.join(workspaceDir, "inline.gif");
      await writePng(offloadedPath);
      await fs.writeFile(inlinePath, TINY_GIF_BUFFER);
      const inlineImage = gifImage();
      const runtime = attachRuntimePromptMediaFacts(
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: "compare" }, inlineImage],
        },
        [{ path: offloadedPath, contentType: "image/png" }],
        ["offloaded", "inline"],
      ) as unknown as AgentMessage;
      const persisted = persistedMedia("compare", [offloadedPath, inlinePath]);
      const serialized = JSON.stringify(persisted);
      const restored =
        owner === "recorder"
          ? (JSON.parse(serialized) as AgentMessage)
          : restoredMedia(runtime, persisted);

      expect(readRuntimePromptMediaFacts(restored)).toBeUndefined();
      const result = await hydrate([restored], workspaceDir);
      expect((result[0] as unknown as { content?: unknown }).content).toEqual([
        { type: "text", text: "compare" },
        pngImage(),
        inlineImage,
      ]);
    },
  );

  it("keeps duplicate fact slots across serialize and restore", async () => {
    const { workspaceDir, imagePath } = await pngFile("same.png");
    const inlineImage = pngImage();
    const persisted = persistedMedia("compare duplicates", [imagePath, imagePath]);
    const restored = restoredMedia(
      {
        role: "user",
        content: [{ type: "text", text: "compare duplicates" }, inlineImage],
      } as AgentMessage,
      persisted,
    );

    const result = await hydrate([restored], workspaceDir);
    const content = (result[0] as unknown as { content?: unknown[] }).content ?? [];
    expect(content.filter((block) => (block as { type?: unknown }).type === "image")).toEqual([
      inlineImage,
      inlineImage,
    ]);
  });
});

describe("admitted media references", () => {
  const image = (data = TINY_PNG_BASE64) => ({
    type: "image" as const,
    data,
    mimeType: "image/png",
  });
  const sandboxAt = (root: string) => ({ root, bridge: createHostSandboxFsBridge(root) });
  async function writeImage(root: string, name = "photo.png") {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.from(TINY_PNG_BASE64, "base64"));
    return target;
  }
  it("hydrates sandbox-staged paths while retaining the inbound media identity", async () => {
    const sandboxRoot = tempDirs.make("openclaw-native-image-sbx-uri-");
    const mediaId = "telegram-photo.png";
    await writeImage(sandboxRoot, `media/inbound/${mediaId}`);

    const result = await loadImages({
      prompt: "",
      media: [
        {
          path: `media/inbound/${mediaId}`,
          url: `media://inbound/${mediaId}`,
          staged: true,
          contentType: "image/png",
        },
      ],
      workspaceDir: sandboxRoot,
      workspaceOnly: true,
      sandbox: sandboxAt(sandboxRoot),
    });
    expect(result.images[0]).toMatchObject(image());
  });
  it.each([false, true])(
    "rejects encoded traversal claim-check facts (sandbox=%s)",
    async (sandboxed) => {
      const result = await loadImages({
        prompt: "legacy ticket is carried structurally",
        media: [{ url: "media://inbound/%2e%2e%2fsecret.png", contentType: "image/png" }],
        workspaceDir: "/tmp",
        sandbox: sandboxed ? sandboxAt("/tmp") : undefined,
      });

      expect(result).toMatchObject({ loadedCount: 0, skippedCount: 1, images: [] });
    },
  );
  it("hydrates a path-less transcript image from the staged sandbox twin", async () => {
    const sandboxRoot = tempDirs.make("openclaw-staged-transcript-");
    const stagedPath =
      "media/inbound/openclaw-staged-abc/input-photo---11111111-1111-1111-1111-111111111111.png";
    const mediaUri = "media://inbound/photo---11111111-1111-1111-1111-111111111111.png";
    const hostPath = path.join(sandboxRoot, "outside-store", "photo.png");
    await writeImage(sandboxRoot, stagedPath);
    const result = await loadImages({
      prompt: `inspect\n[media attached: ${mediaUri}]`,
      media: [
        {
          path: stagedPath,
          url: mediaUri,
          contentType: "image/png",
          staged: true,
          hydrationSuppressed: true,
        },
        { path: hostPath, url: mediaUri, contentType: "image/png" },
      ],
      userTurnTranscriptRecorder: {
        resolveMessage: async () =>
          ({
            role: "user",
            content: "inspect",
            __openclaw: {
              media: [{ url: mediaUri, contentType: "image/png", kind: "image" }],
            },
          }) as never,
      },
      imageOrder: ["offloaded"],
      workspaceDir: sandboxRoot,
      workspaceOnly: true,
      sandbox: sandboxAt(sandboxRoot),
    });

    expect(result).toMatchObject({ failedMediaCount: 0, images: [{ data: TINY_PNG_BASE64 }] });
  });
  it("keeps a recorded inline image when only its managed staged copy is suppressed", async () => {
    const sandboxRoot = tempDirs.make("openclaw-staged-inline-");
    const stagedPath =
      "media/inbound/openclaw-staged-abc/input-photo---22222222-2222-2222-2222-222222222222.png";
    const mediaUri = "media://inbound/photo---22222222-2222-2222-2222-222222222222.png";
    await writeImage(sandboxRoot, stagedPath);
    const load = (media?: Parameters<typeof loadImages>[0]["media"]) =>
      loadImages({
        prompt: "inspect",
        media,
        existingImages: [image()],
        imageOrder: ["inline"],
        userTurnTranscriptRecorder: {
          resolveMessage: async () =>
            ({
              role: "user",
              content: "inspect",
              __openclaw: {
                media: [{ url: mediaUri, contentType: "image/png", kind: "image" }],
                mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
              },
            }) as never,
        },
        workspaceDir: sandboxRoot,
        workspaceOnly: true,
        sandbox: sandboxAt(sandboxRoot),
      });

    expect(await load()).toMatchObject({ failedMediaCount: 0, images: [image()] });
    expect(
      await load([
        {
          path: stagedPath,
          url: mediaUri,
          contentType: "image/png",
          staged: true,
          hydrationSuppressed: true,
        },
      ]),
    ).toMatchObject({ failedMediaCount: 0, images: [image()] });
  });
});

describe("persisted image replay", () => {
  const mediaAt = (...paths: string[]) =>
    paths.map((file) => ({ path: file, contentType: "image/png" }));
  let workspaceDir: string;
  const options = (): Parameters<typeof hydratePromptMediaMessages>[1] => ({
    workspaceDir,
    model: { input: ["text", "image"] },
  });
  const hydrateReplay = async (message: AgentMessage, workspaceOnly = true) =>
    (await hydratePromptMediaMessages([message], { ...options(), workspaceOnly }))[0];
  const contentOf = (message: AgentMessage | undefined) => {
    if (!message) {
      throw new Error("Expected a hydrated message");
    }
    return "content" in message ? message.content : undefined;
  };
  const REPLAY_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==";
  const image = (data = REPLAY_PNG_BASE64) => ({
    type: "image" as const,
    data,
    mimeType: "image/png",
  });
  const png = (r = 0, g = 0, b = 0) => createSolidPngBuffer(1, 1, { r, g, b });
  const tinyPng = Buffer.from(REPLAY_PNG_BASE64, "base64");
  async function writeImage(dir: string, name: string, data: Uint8Array = tinyPng) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    return target;
  }
  const persistedMessage = (content: UserMessage["content"], media: MediaFact[]) =>
    ({ role: "user", content, __openclaw: { media } }) as unknown as AgentMessage;
  const layout = (slots: MediaImageLayout["slots"], suppressedFactIndexes: number[] = []) => ({
    slots,
    suppressedFactIndexes,
  });
  afterEach(() => vi.restoreAllMocks());
  beforeEach(() => {
    workspaceDir = tempDirs.make("openclaw-replay-");
  });
  it.each(["inline", "managed", "prepared"])(
    "keeps %s HEIC through the provider handoff without reviving omitted siblings",
    async (kind) => {
      const jpeg = await imageOps.resizeToJpeg({
        buffer: createSolidPngBuffer(160, 96, { r: 10, g: 20, b: 30 }),
        maxSide: 160,
        quality: 90,
      });
      vi.spyOn(imageOps, "convertHeicToJpeg").mockResolvedValue(jpeg);
      vi.spyOn(imageOps, "resizeToJpeg").mockResolvedValue(jpeg);
      const data = await fs.readFile(
        new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
        "base64",
      );
      const block = { ...image(data), mimeType: "image/heic" };
      setTestEnvValue("OPENCLAW_STATE_DIR", workspaceDir);
      const id = "switch.heic";
      await writeImage(
        path.join(workspaceDir, "media", "inbound"),
        id,
        Buffer.from(data, "base64"),
      );
      const session = { ...options(), imageSessionKey: workspaceDir };
      const responses = "openai-chatgpt-responses";
      for (const first of [responses, "google-generative-ai"]) {
        const key = workspaceDir + first;
        const late = path.join(workspaceDir, first + ".png");
        const message = persistedMessage(kind === "inline" ? [block] : [], [
          kind === "inline"
            ? { kind: "image" }
            : { url: "media://inbound/" + id, contentType: "image/heic" },
          ...mediaAt(late),
        ]);
        const send = async (api: string, imageSessionKey: string, prepared = false) => {
          const input = structuredClone(message);
          if (prepared) {
            Reflect.set(input, "content", [
              { type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64") },
            ]);
            Reflect.set(Reflect.get(input, "__openclaw"), "mediaImageBlockFactIndexes", [0]);
          }
          const hydrated = await hydratePromptMediaMessages([input], {
            ...session,
            imageSessionKey,
            model: { ...session.model, api },
          });
          const request = await materializeProviderContext({
            ...session,
            imageSessionKey,
            modelApi: api,
            context: { messages: convertToLlm(hydrated) },
          });
          const content = request.messages[0]?.content;
          return Array.isArray(content) ? content.filter((part) => part.type === "image") : [];
        };
        const initial = await send(first, key, kind === "prepared" && first === responses);
        await writeImage(workspaceDir, first + ".png");
        expect(await send("google-generative-ai", key)).toEqual([block]);
        expect(await send(responses, key)).toEqual([
          {
            type: "image",
            mimeType: "image/jpeg",
            data: jpeg.toString("base64"),
          },
        ]);
        expect(await send(first, key)).toEqual(initial);
      }
    },
  );
  it("asks for JPEG or PNG after a partial decode without losing the native HEIC", async () => {
    const data = await fs.readFile(
      new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      "base64",
    );
    const tile = await imageOps.resizeToJpeg({ buffer: png(), maxSide: 1, quality: 90 });
    vi.spyOn(imageOps, "convertHeicToJpeg").mockResolvedValue(tile);
    const message = persistedMessage(
      [{ ...image(data), mimeType: "image/heic" }],
      [{ kind: "image" }],
    );
    const session = {
      ...options(),
      maxDimensionPx: 511,
      imageSessionKey: workspaceDir,
      model: { input: ["text", "image"], api: "openai-responses" },
    };
    const native = { ...session, model: { ...session.model, api: "google-generative-ai" } };
    const replay = async () =>
      contentOf((await hydratePromptMediaMessages([structuredClone(message)], native))[0]);
    const original = [{ ...image(data), mimeType: "image/heic" }];
    expect(await replay()).toEqual(original);
    const hydrated = await hydratePromptMediaMessages([structuredClone(message)], session);
    for (let attempt = 0; attempt < 2; attempt++) {
      const request = await materializeProviderContext({
        ...session,
        modelApi: session.model.api,
        context: { messages: convertToLlm(hydrated) },
      });
      expect(request.messages[0]?.content).toEqual([
        { type: "text", text: expect.stringContaining("JPEG or PNG") },
      ]);
    }
    expect(await replay()).toEqual(original);
  });
  it("keeps only the readable HEIC for native replay when the first Responses decode fails", async () => {
    setTestEnvValue("OPENCLAW_STATE_DIR", workspaceDir);
    const dir = path.join(workspaceDir, "media", "inbound");
    const data = await fs.readFile(
      new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
    );
    await writeImage(dir, "first.heic", data);
    const decode = vi
      .spyOn(imageOps, "convertHeicToJpeg")
      .mockRejectedValue(new RastermillUnavailableError("encode", "missing"));
    const message = persistedMessage(
      [],
      ["first.heic", "late.png"].map((name) => ({ url: "media://inbound/" + name })),
    );
    const replay = async (api: string) => {
      const session = { ...options(), imageSessionKey: workspaceDir, maxDimensionPx: 509 };
      const hydrated = await hydratePromptMediaMessages([structuredClone(message)], {
        ...session,
        model: { input: ["text", "image"], api },
      });
      const request = await materializeProviderContext({
        ...session,
        modelApi: api,
        context: { messages: convertToLlm(hydrated) },
      });
      const content = request.messages[0]?.content;
      return Array.isArray(content) ? content.filter((item) => item.type === "image") : [];
    };
    expect(await replay("openai-responses")).toEqual([]);
    expect(decode).toHaveBeenCalledWith(data);
    await writeImage(dir, "late.png");
    const original = [{ ...image(data.toString("base64")), mimeType: "image/heic" }];
    expect(await replay("google-generative-ai")).toEqual(original);
    expect(await replay("openai-responses")).toEqual([]);
    expect(await replay("google-generative-ai")).toEqual(original);
    await writeImage(dir, "first.heic", tinyPng);
    expect(await replay("google-generative-ai")).toEqual([]);
  });
  it.each(["google-generative-ai", "openai-responses"])(
    "handles a legacy managed HEIC derivative on %s",
    async (api) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", workspaceDir);
      const id = "cached.heic";
      const data = await fs.readFile(
        new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      const jpeg = await imageOps.resizeToJpeg({ buffer: png(), maxSide: 1, quality: 90 });
      await writeImage(path.join(workspaceDir, "media", "inbound"), id, data);
      await writeInboundImageDerivative(id, "80x5242880", jpeg);
      const decode = vi
        .spyOn(imageOps, "convertHeicToJpeg")
        .mockRejectedValue(new Error("no decoder"));
      const message = persistedMessage(
        [],
        [{ url: "media://inbound/" + id, contentType: "image/heic" }],
      );
      const [result] = await hydratePromptMediaMessages([message], {
        ...options(),
        model: { input: ["text", "image"], api },
        maxDimensionPx: 80,
      });
      if (api === "openai-responses") {
        expect(decode).toHaveBeenCalledWith(data);
        expect(contentOf(result)).not.toContainEqual(expect.objectContaining({ type: "image" }));
        const request = await materializeProviderContext({
          ...options(),
          maxDimensionPx: 80,
          modelApi: api,
          context: { messages: convertToLlm([message]) },
        });
        expect(request.messages[0]?.content).toContainEqual({
          type: "text",
          text: expect.stringContaining("JPEG or PNG"),
        });
        return;
      }
      expect(contentOf(result)).toEqual([
        { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
      ]);
      expect(decode).not.toHaveBeenCalled();
    },
  );
  it.each(["legacy", "no-mime", "both", "native-first"] as const)(
    "retains a managed HEIC across route changes with %s cache slots",
    async (cache) => {
      setTestEnvValue("OPENCLAW_STATE_DIR", workspaceDir);
      const id = "upgrade.heic";
      const data = await fs.readFile(
        new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      await writeImage(path.join(workspaceDir, "media", "inbound"), id, data);
      const legacy = await imageOps.resizeToJpeg({ buffer: png(255), maxSide: 1, quality: 90 });
      const verified = await imageOps.resizeToJpeg({
        buffer: png(0, 255),
        maxSide: 1,
        quality: 90,
      });
      const maxDimensionPx = { legacy: 78, "no-mime": 77, both: 79, "native-first": 76 }[cache];
      const variant = `${maxDimensionPx}x5242880`;
      if (cache !== "native-first") {
        await writeInboundImageDerivative(id, variant, legacy);
      }
      const decode = vi.spyOn(imageOps, "convertHeicToJpeg");
      if (cache === "both") {
        await writeInboundImageDerivative(id, `${variant}-heic-v2`, verified);
        decode.mockRejectedValue(new Error("decoder unavailable"));
      } else {
        decode.mockResolvedValue(
          await imageOps.resizeToJpeg({
            buffer: createSolidPngBuffer(160, 96, { r: 0, g: 255, b: 0 }),
            maxSide: 160,
            quality: 90,
          }),
        );
        vi.spyOn(imageOps, "resizeToJpeg").mockResolvedValue(verified);
      }
      const reads = vi.spyOn(webMedia, "loadWebMediaRaw");
      const replay = async (api: string, expected: Buffer) => {
        const message = persistedMessage(
          [],
          [
            {
              url: "media://inbound/" + id,
              ...(cache === "no-mime" ? {} : { contentType: "image/heic" }),
            },
          ],
        );
        const hydrated = await hydratePromptMediaMessages([message], {
          ...options(),
          imageSessionKey: workspaceDir,
          maxDimensionPx,
          model: { input: ["text", "image"], api },
        });
        expect(contentOf(hydrated[0])).toEqual([
          { type: "image", mimeType: "image/jpeg", data: expected.toString("base64") },
        ]);
        const request = await materializeProviderContext({
          ...options(),
          imageSessionKey: workspaceDir,
          maxDimensionPx,
          modelApi: api,
          context: { messages: convertToLlm(hydrated) },
        });
        expect(request.messages[0]?.content).toEqual(contentOf(hydrated[0]));
      };
      const native = "google-generative-ai";
      const responses = "openai-responses";
      const hasLegacy = cache === "legacy" || cache === "no-mime";
      if (hasLegacy) {
        await replay(native, legacy);
      }
      if (cache === "native-first") {
        await replay(native, verified);
        expect(await readInboundImageDerivative(id, `${variant}-heic-v2`)).toEqual(verified);
        decode.mockRejectedValue(new Error("decoder unavailable"));
      }
      await replay(responses, verified);
      expect(reads).toHaveBeenCalled();
      reads.mockClear();
      await replay(native, hasLegacy ? legacy : verified);
      await replay(responses, verified);
      expect(reads).not.toHaveBeenCalled();
      expect(decode).toHaveBeenCalledTimes(cache === "both" ? 0 : 1);
    },
  );
  it("uses the shared resize for a managed PNG without a content type on Responses", async () => {
    setTestEnvValue("OPENCLAW_STATE_DIR", workspaceDir);
    const id = "shot.png";
    await writeImage(path.join(workspaceDir, "media", "inbound"), id);
    const jpeg = await imageOps.resizeToJpeg({ buffer: png(), maxSide: 1, quality: 90 });
    await writeInboundImageDerivative(id, "80x5242880", jpeg);
    const reads = vi.spyOn(webMedia, "loadWebMediaRaw");
    const [result] = await hydratePromptMediaMessages(
      [persistedMessage([], [{ url: "media://inbound/" + id }])],
      {
        ...options(),
        maxDimensionPx: 80,
        model: { input: ["text", "image"], api: "openai-responses" },
      },
    );
    expect(contentOf(result)).toEqual([
      { type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64") },
    ]);
    expect(reads).not.toHaveBeenCalled();
  });
  it.each(["openai-responses", "google-generative-ai"])(
    "reports a partial local HEIC frame on %s",
    async (api) => {
      const data = await fs.readFile(
        new URL("../../../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      await writeImage(workspaceDir, "grid.heic", data);
      const tile = await imageOps.resizeToJpeg({ buffer: png(), maxSide: 1, quality: 90 });
      vi.spyOn(imageOps, "convertHeicToJpeg").mockResolvedValue(tile);
      const result = await detectAndLoadPromptImages({
        workspaceDir,
        workspaceOnly: true,
        maxDimensionPx: api === "openai-responses" ? 512 : 75,
        prompt: "Describe ./grid.heic",
        model: { input: ["text", "image"], api },
      });
      expect(result.loadedCount).toBe(1);
      expect(imageOps.convertHeicToJpeg).toHaveBeenCalledWith(data);
      expect(result).toMatchObject({
        images: [],
        failedMediaCount: 1,
        failedMediaReasons: ["incomplete HEIC image"],
      });
    },
  );
  it("keeps omitted images omitted and resized inline images included on later requests", async () => {
    const imagePath = path.join(workspaceDir, "late.png");
    const inline = image(createSolidPngBuffer(40, 100, { r: 255, g: 0, b: 0 }).toString("base64"));
    const text = { type: "text" as const, text: "inspect" };
    const message = persistedMessage([text, inline], [{ kind: "image" }, ...mediaAt(imagePath)]);
    const sessionOptions = {
      ...options(),
      workspaceOnly: true,
      maxDimensionPx: 50,
      onCurrentTurnImageFailure: () => {},
      imageSessionKey: promptImageSessionKey({ sessionId: "first", agentId: "main", workspaceDir }),
    };
    const first = await hydratePromptMediaMessages([message], sessionOptions);
    const firstRequest = await materializeProviderContext({
      ...sessionOptions,
      context: { messages: convertToLlm(first) },
    });
    await writeImage(workspaceDir, "late.png");
    for (const scope of [
      { sessionId: "second", agentId: "main" },
      { sessionId: "first", agentId: "other" },
    ]) {
      const independent = await hydratePromptMediaMessages([structuredClone(message)], {
        ...sessionOptions,
        imageSessionKey: promptImageSessionKey({ ...scope, workspaceDir }),
      });
      expect(contentOf(independent[0])).toContainEqual(image());
    }
    const replay = await hydratePromptMediaMessages(
      [structuredClone(message), { role: "user", content: "next", timestamp: 2 }],
      sessionOptions,
    );
    const secondRequest = await materializeProviderContext({
      ...sessionOptions,
      context: { messages: convertToLlm(replay) },
    });
    expect(secondRequest.messages[0]).toEqual(firstRequest.messages[0]);
    expect(secondRequest.messages[0]?.content).toEqual([
      text,
      { type: "text", text: buildPromptImageFailureNotice(1) },
      expect.objectContaining({ type: "image" }),
    ]);
  });
  it("keeps persisted facts and asks the active turn to resend an unreadable image", async () => {
    const media = mediaAt(path.join(workspaceDir, "missing.png"));
    const message = {
      role: "user",
      content: "here",
      __openclaw: { media, mediaImageLayout: { slots: [{ kind: "offloaded", factIndex: 0 }] } },
    } as unknown as AgentMessage;
    const onCurrentTurnImageFailure = vi.fn();
    const result = await hydratePromptMediaMessages([message], {
      ...options(),
      workspaceOnly: true,
      onCurrentTurnImageFailure,
    });
    expect(onCurrentTurnImageFailure).toHaveBeenCalledExactlyOnceWith(1);
    expect(result[0]).toMatchObject({ __openclaw: { media } });
    expect(result[0]).toHaveProperty("content", [
      { type: "text", text: "here" },
      { type: "text", text: buildPromptImageFailureNotice(1) },
    ]);
  });
  it("prefers persisted fact-index layout when runtime order is also present", async () => {
    const describedPath = await writeImage(workspaceDir, "described.png", png(255));
    const inlinePath = await writeImage(workspaceDir, "inline.png");
    const offloadedBuffer = png(0, 0, 255);
    const offloadedPath = await writeImage(workspaceDir, "offloaded.png", offloadedBuffer);
    const inlineImage = image();
    const media = mediaAt(describedPath, inlinePath, offloadedPath);
    const persisted = buildPersistedUserTurnMessage({
      text: "compare",
      media,
      mediaImageLayout: layout(
        [
          { kind: "inline", factIndex: 1 },
          { kind: "offloaded", factIndex: 2 },
        ],
        [0],
      ),
    });
    const message = attachRuntimePromptMediaFacts(
      {
        ...persisted,
        content: [{ type: "text" as const, text: "compare" }, inlineImage],
      } as AgentMessage,
      media,
      ["inline", "offloaded"],
    );

    const first = await hydrateReplay(message);
    const firstContent = contentOf(first);
    expect(firstContent).toEqual([
      { type: "text", text: "compare" },
      inlineImage,
      image(offloadedBuffer.toString("base64")),
    ]);

    const serialized = JSON.stringify(first);
    for (const { path: file } of media) {
      await fs.rm(file);
    }
    expect(contentOf(await hydrateReplay(JSON.parse(serialized) as AgentMessage))).toEqual(
      firstContent,
    );
  });
});
