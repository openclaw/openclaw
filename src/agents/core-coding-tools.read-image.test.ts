import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createTinyJpegBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import { encodePngRgba } from "../media/png-encode.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { loadManifestMetadataSnapshot } from "../plugins/manifest-contract-eligibility.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { createCoreCodingTools } from "./core-coding-tools.js";
import { createEmptyPreparedModelRuntimeFixture } from "./embedded-agent-runner/model.fixture.test-support.js";
import { prepareCoreToolPolicy } from "./prepared-tool-surface.js";
import type { SandboxFsMount } from "./sandbox/fs-bridge.types.js";
import { resolveSandboxFsPathWithMounts } from "./sandbox/fs-paths.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { getTextContent } from "./test-helpers/agent-tools-fs-helpers.js";
import {
  createHostSandboxFsBridge,
  createSandboxFsBridgeFromResolver,
} from "./test-helpers/host-sandbox-fs-bridge.js";
import { createImageTool } from "./tools/image-tool.js";
import { git, initializeGitFixture } from "./worktrees/git-fixture.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const png = encodePngRgba(Buffer.from([255, 0, 0, 255]), 1, 1);

function imageTools(
  root: string,
  bridge?: ReturnType<typeof createHostSandboxFsBridge>,
  mediaMaxMb?: number,
  model?: {
    id?: string;
    maxBytes: number;
    auto?: boolean;
    fallbackBytes?: number;
    input?: ("text" | "image")[];
    textOnly?: boolean;
    textOnlyFallback?: boolean;
  },
  codingRoot = root,
  imageModel = model ? "proof/vision" : "anthropic/claude-haiku-4-5",
) {
  const config: import("../config/config.js").OpenClawConfig = {
    agents: {
      defaults: {
        model: { primary: "proof/text" },
        imageModel: model?.auto
          ? undefined
          : { primary: imageModel, fallbacks: model?.fallbackBytes ? ["proof/strict"] : [] },
        mediaMaxMb,
      },
    },
    models: !model
      ? undefined
      : {
          providers: {
            proof: {
              baseUrl: "https://example.invalid",
              apiKey: "test-provider",
              api: "openai-completions",
              models: [
                { id: model.id ?? "vision", maxBytes: model.maxBytes },
                ...(model.fallbackBytes ? [{ id: "strict", maxBytes: model.fallbackBytes }] : []),
              ].map(({ id, maxBytes }) => ({
                id,
                name: "Test vision",
                reasoning: false,
                input:
                  model.input ??
                  ((id === "strict" ? model.textOnlyFallback : model.textOnly)
                    ? ["text"]
                    : ["text", "image"]),
                contextWindow: 128000,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                mediaInput: { image: { maxBytes } },
              })),
            },
          },
        },
  };
  const tools = createCoreCodingTools({
    ...prepareCoreToolPolicy({ config }),
    codingRoot,
    containmentRoot: root,
    includeBaseCodingTools: true,
    shellTools: "disabled",
    readOnly: true,
    applyPatchEnabled: false,
    applyPatchWorkspaceOnly: true,
    workspaceOnly: true,
    modelHasVision: false,
    execDefaults: {},
    processDefaults: {},
    sandbox: bridge
      ? createSandboxTestContext({
          overrides: { workspaceDir: root, containerWorkdir: "/workspace", fsBridge: bridge },
        })
      : undefined,
  });
  const read = tools.find((tool) => tool.name === "read");
  assert.isDefined(read);
  const makeViewer = () =>
    createImageTool({
      agentDir: root,
      workspaceDir: root,
      modelHasVision: false,
      config,
      fsPolicy: { workspaceOnly: true },
      sandbox: bridge ? { root, bridge } : undefined,
    });
  const viewer =
    model && !model.auto
      ? makeViewer()
      : withPluginMetadataSnapshotScope(
          loadManifestMetadataSnapshot({ config, workspaceDir: root }),
          makeViewer,
          { config, workspaceDir: root, trustConfigIdentity: true },
        );
  assert.isNotNull(viewer);
  const notice = async (file: string) => {
    const result = await read.execute("read-image", { path: file });
    expect(result.content.some((part) => part.type === "image")).toBe(false);
    const text = getTextContent(result);
    expect(text).toContain("does not support images");
    return text;
  };
  return { tools, withViewer: [...tools, viewer], notice };
}

it("omits the hint when only the reader can open a sibling run directory", async () => {
  const root = tempDirs.make("read-sibling-");
  const workspace = path.join(root, "main");
  const task = path.join(root, "task");
  await fs.mkdir(workspace);
  await fs.mkdir(task);
  await fs.writeFile(path.join(task, "pixel.png"), png);
  const { tools, notice } = imageTools(task);
  const { withViewer } = imageTools(workspace);
  const viewer = withViewer.find((tool) => tool.name === "view_image");
  assert.isDefined(viewer);
  finalizeAgentToolAvailability([...tools, viewer]);
  expect(await notice("pixel.png")).not.toContain("view_image");
});

it("normalizes configured image model IDs before using their byte limits", async () => {
  const root = tempDirs.make("read-normalized-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  await fs.writeFile(path.join(root, "local.gif"), gif);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    id: "vision ",
    maxBytes: gif.length - 1,
  });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("local.gif")).not.toContain("view_image");
});

it.each(["global", "codex", "missing", "none"])(
  "checks subscription availability without loading the capability (disabled=%s)",
  async (disabled) => {
    const root = tempDirs.make("read-cold-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { tools, notice } = imageTools(root);
    const config = {
      agents: { defaults: { model: { primary: "openai/gpt-5.4" } } },
      plugins:
        disabled === "global"
          ? { enabled: false }
          : disabled === "codex"
            ? { entries: { codex: { enabled: false } } }
            : {},
    };
    const viewer = createImageTool({
      preparedModelRuntime: {
        ...createEmptyPreparedModelRuntimeFixture({
          agentDir: root,
          config,
          metadataSnapshot: loadManifestMetadataSnapshot({ config, workspaceDir: root }),
          createStores: () => expect.fail("checking the hint must not open a model store"),
        }),
        mediaCapabilityProviders: {
          mediaUnderstandingProviders:
            disabled === "none"
              ? [
                  {
                    id: "codex",
                    capabilities: ["image"],
                    defaultModels: { image: "gpt-6-astra" },
                    describeImage: async () =>
                      expect.fail("checking the hint must not call the image provider"),
                  },
                ]
              : [],
          imageGenerationProviders: undefined,
          videoGenerationProviders: undefined,
          musicGenerationProviders: undefined,
        },
      },
      agentDir: root,
      workspaceDir: root,
      modelHasVision: false,
      config,
      authProfileStore: {
        version: 1,
        profiles: {
          "openai:default": {
            type: "oauth",
            provider: "openai",
            access: "test-access",
            refresh: "test-refresh",
            expires: 4102444800000,
          },
        },
      },
      fsPolicy: { workspaceOnly: true },
    });
    assert.isNotNull(viewer);
    finalizeAgentToolAvailability([...tools, viewer]);
    const runtime = await import("../plugins/capability-provider-runtime.js");
    using resolve = vi.spyOn(runtime, "resolvePluginCapabilityProvider").mockReturnValue(undefined);
    const manifest = await import("../plugins/manifest-contract-eligibility.js");
    using metadata = vi.spyOn(manifest, "loadManifestMetadataSnapshot");
    const pluginMetadata = await import("../plugins/plugin-metadata-snapshot.js");
    using authMetadata = vi.spyOn(pluginMetadata, "loadPluginMetadataSnapshot");
    expect((await notice("pixel.png")).includes("view_image")).toBe(disabled === "none");
    expect(metadata).not.toHaveBeenCalled();
    expect(authMetadata).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  },
);

it("does not use a manifest capability as an image handler for text-only OpenRouter", async () => {
  const root = tempDirs.make("read-router-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { tools, notice } = imageTools(root);
  const config: import("../config/config.js").OpenClawConfig = {
    agents: { defaults: { imageModel: { primary: "openrouter/acme/local-text" } } },
    models: {
      providers: {
        openrouter: {
          api: "openai-completions",
          baseUrl: "https://example.invalid",
          models: [
            {
              id: "acme/local-text",
              name: "Local text",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    },
  };
  const metadataSnapshot = loadManifestMetadataSnapshot({ config, workspaceDir: root });
  const viewer = withPluginMetadataSnapshotScope(
    metadataSnapshot,
    () =>
      createImageTool({
        agentDir: root,
        workspaceDir: root,
        modelHasVision: false,
        config,
        fsPolicy: { workspaceOnly: true },
      }),
    { config, workspaceDir: root, trustConfigIdentity: true },
  );
  assert.isNotNull(viewer);
  finalizeAgentToolAvailability([...tools, viewer]);
  expect(await notice("pixel.png")).not.toContain("view_image");
});

it("skips automatic provider auth when assembly misses the snapshot", async () => {
  const root = tempDirs.make("read-auto-miss-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const current = await import("../plugins/current-plugin-metadata-snapshot.js");
  using missing = vi.spyOn(current, "getCurrentPluginMetadataSnapshot").mockReturnValue(undefined);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    auto: true,
    maxBytes: 4096,
  });
  finalizeAgentToolAvailability(withViewer);
  expect(missing).toHaveBeenCalledWith(
    expect.objectContaining({ allowSynchronousPolicyRead: false }),
  );
  const auth = await import("../plugins/provider-auth-scope.js");
  using scope = vi.spyOn(auth, "resolveProviderAuthScope");
  const text = await notice("pixel.png");
  expect(scope).not.toHaveBeenCalled();
  expect(text).not.toContain("view_image");
});

it("does not load provider setup for a configured automatic image candidate", async () => {
  const root = tempDirs.make("read-setup-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    auto: true,
    maxBytes: 4096,
  });
  finalizeAgentToolAvailability(withViewer);
  const setup = await import("../plugins/setup-registry.js");
  using resolve = vi.spyOn(setup, "resolvePluginSetupProviderCore").mockReturnValue(undefined);
  expect(await notice("pixel.png")).toContain("view_image");
  expect(resolve).not.toHaveBeenCalledWith(expect.objectContaining({ provider: "proof" }));
});

it("suggests the run file relative to the viewer workspace", async () => {
  const root = tempDirs.make("openclaw-read-image-");
  const task = path.join(root, "task");
  await fs.mkdir(task);
  await fs.writeFile(path.join(root, "pixel.png"), png);
  await fs.writeFile(
    path.join(task, "pixel.png"),
    encodePngRgba(Buffer.from([0, 255, 0, 255]), 1, 1),
  );
  const { withViewer, notice } = imageTools(root, undefined, undefined, undefined, task);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).toContain('view_image with {"path":"./task/pixel.png"}');
});

it.each([false, true])(
  "offers the callable viewer on a shared path (sandbox %s)",
  async (sandboxed) => {
    const root = tempDirs.make("openclaw-read-image-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { tools, withViewer, notice } = imageTools(
      root,
      sandboxed ? createHostSandboxFsBridge(root) : undefined,
    );
    const file = sandboxed ? "/workspace/pixel.png" : "pixel.png";
    finalizeAgentToolAvailability(tools);
    expect(await notice(file)).not.toContain("view_image");
    finalizeAgentToolAvailability(withViewer);
    const expectedPath = sandboxed ? "/workspace/pixel.png" : "./pixel.png";
    expect(await notice(file)).toContain(
      `view_image with ${JSON.stringify({ path: expectedPath })}`,
    );
    const aliases = ["@pixel.png", " pixel.png"];
    if (process.platform !== "win32") {
      aliases.push("MEDIA:pixel.png", "pixel.png ");
    }
    for (const alias of aliases) {
      await fs.writeFile(
        path.join(root, alias),
        encodePngRgba(Buffer.from([0, 255, 0, 255]), 1, 1),
      );
      expect(await notice(alias)).not.toContain("view_image");
    }
    finalizeAgentToolAvailability(withViewer, { toolExecutionAllow: ["read"] });
    expect(await notice(file)).not.toContain("view_image");
  },
);

it("suggests the unique on-disk screenshot name after a filename correction", async () => {
  const root = tempDirs.make("openclaw-read-image-");
  const stored = "Screenshot 2026-12-18 at 9.51.03\u202fPM.png";
  await fs.writeFile(path.join(root, stored), png);
  const { withViewer, notice } = imageTools(root);
  finalizeAgentToolAvailability(withViewer);
  const text = await notice(stored.replace("\u202f", " "));
  expect(text).toContain("Resolved filename");
  expect(text).toContain("view_image with " + JSON.stringify({ path: "./" + stored }));
});

it("keeps the default source cap for a PNG the viewer can shrink", async () => {
  const root = tempDirs.make("openclaw-read-image-");
  const file = path.join(root, "padded.png");
  await fs.writeFile(file, png);
  await fs.truncate(file, 25 * 1024 * 1024);
  const { withViewer, notice } = imageTools(root);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("padded.png")).toContain('view_image with {"path":"./padded.png"}');
});

it.each([false, true])(
  "checks the image model byte limit without a media override (auto=%s)",
  async (auto) => {
    const root = tempDirs.make("openclaw-read-image-");
    const file = path.join(root, "model.gif");
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
    await fs.writeFile(file, gif);
    const limited = imageTools(root, undefined, undefined, { auto, maxBytes: gif.length - 1 });
    finalizeAgentToolAvailability(limited.withViewer);
    expect(await limited.notice("model.gif")).not.toContain("view_image");
    const allowed = imageTools(root, undefined, undefined, { auto, maxBytes: gif.length });
    finalizeAgentToolAvailability(allowed.withViewer);
    expect(await allowed.notice("model.gif")).toContain('view_image with {"path":"./model.gif"}');
  },
);

it.each([false, true])(
  "requires an image-capable model on the viewer route (fallback=%s)",
  async (fallback) => {
    const root = tempDirs.make("read-input-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { withViewer, notice } = imageTools(root, undefined, undefined, {
      textOnly: true,
      maxBytes: 10000,
      fallbackBytes: fallback ? 10000 : undefined,
    });
    finalizeAgentToolAvailability(withViewer);
    expect((await notice("pixel.png")).includes("view_image")).toBe(fallback);
  },
);

it("respects the smaller GIF budget of an admitted text-only fallback", async () => {
  const root = tempDirs.make("read-fallback-limit-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  await fs.writeFile(path.join(root, "mixed.gif"), gif);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    maxBytes: gif.length * 2,
    fallbackBytes: gif.length - 1,
    textOnlyFallback: true,
  });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("mixed.gif")).not.toContain("view_image");
});

it.each([false, true])(
  "requires an image provider for a model without input metadata (provider=%s)",
  async (available) => {
    const root = tempDirs.make("read-provider-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { tools, notice } = imageTools(root);
    const config = { agents: { defaults: { imageModel: { primary: "proof/unknown" } } } };
    const describeImage = vi.fn(async () => ({ text: "description" }));
    const viewer = createImageTool({
      agentDir: root,
      workspaceDir: root,
      modelHasVision: false,
      config,
      fsPolicy: { workspaceOnly: true },
      preparedModelRuntime: {
        ...createEmptyPreparedModelRuntimeFixture({
          agentDir: root,
          config,
          metadataSnapshot: loadManifestMetadataSnapshot({ config, workspaceDir: root }),
          createStores: () => expect.fail("checking the hint must not open a model store"),
        }),
        mediaCapabilityProviders: {
          imageGenerationProviders: undefined,
          videoGenerationProviders: undefined,
          musicGenerationProviders: undefined,
          mediaUnderstandingProviders: available
            ? [{ id: "proof", capabilities: ["image"], describeImage }]
            : [],
        },
      },
    });
    assert.isNotNull(viewer);
    finalizeAgentToolAvailability([...tools, viewer]);
    expect((await notice("pixel.png")).includes("view_image")).toBe(available);
    expect(describeImage).not.toHaveBeenCalled();
  },
);

it("does not recommend a generic viewer with an empty input list", async () => {
  const root = tempDirs.make("read-input-empty-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    maxBytes: 4096,
    input: [],
  });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).not.toContain("view_image");
});

it("offers the viewer for a still image above the encoded limit without encoding twice", async () => {
  const root = tempDirs.make("read-resize-");
  const width = 64;
  const pixels = Buffer.alloc(width * width * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = i / 4;
    pixels[i + 1] = i / 256;
    pixels[i + 3] = 255;
  }
  const image = encodePngRgba(pixels, width, width);
  expect(image.length).toBeGreaterThan(1024);
  await fs.writeFile(path.join(root, "gradient.png"), image);
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: 1024 });
  finalizeAgentToolAvailability(withViewer);
  const media = await import("../media/web-media.js");
  using optimize = vi.spyOn(media, "optimizeImageBufferForWebMedia");
  expect(await notice("gradient.png")).toContain('view_image with {"path":"./gradient.png"}');
  expect(optimize).not.toHaveBeenCalled();
});

it("checks a wide PNG without a second encode for the viewer", async () => {
  const root = tempDirs.make("read-encode-");
  await fs.writeFile(
    path.join(root, "large.png"),
    encodePngRgba(Buffer.alloc(3000 * 4, 255), 3000, 1),
  );
  const { withViewer, notice } = imageTools(root);
  finalizeAgentToolAvailability(withViewer);
  const media = await import("../media/web-media.js");
  using optimize = vi.spyOn(media, "optimizeImageBufferForWebMedia");
  expect(await notice("large.png")).toContain("view_image");
  expect(optimize).not.toHaveBeenCalled();
});

it("does not let a fallback hide an unresolved primary limit", async () => {
  const root = tempDirs.make("read-primary-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  gif.writeUInt16LE(1600, 6);
  gif.writeUInt16LE(1000, 8);
  await fs.writeFile(path.join(root, "wide.gif"), gif);
  const { withViewer, notice } = imageTools(
    root,
    undefined,
    undefined,
    { maxBytes: 4096, fallbackBytes: 4096 },
    root,
    "proof/claude-haiku-4-5",
  );
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("wide.gif")).not.toContain("view_image");
});

it.each(["explicit", "subscription"])(
  "skips manifest discovery on a metadata miss (%s)",
  async (mode) => {
    const root = tempDirs.make("read-no-snapshot-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { tools, notice } = imageTools(root);
    const current = await import("../plugins/current-plugin-metadata-snapshot.js");
    using missing = vi
      .spyOn(current, "getCurrentPluginMetadataSnapshot")
      .mockReturnValue(undefined);
    const viewer = createImageTool({
      agentDir: root,
      workspaceDir: root,
      modelHasVision: false,
      fsPolicy: { workspaceOnly: true },
      config: {
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.4" },
            imageModel: mode === "explicit" ? { primary: "proof/unknown" } : undefined,
          },
        },
      },
      authProfileStore: {
        version: 1,
        profiles: {
          "openai:default": {
            type: "oauth",
            provider: "openai",
            access: "test-access",
            refresh: "test-refresh",
            expires: 4102444800000,
          },
        },
      },
    });
    assert.isNotNull(viewer);
    finalizeAgentToolAvailability([...tools, viewer]);
    const manifest = await import("../plugins/manifest-contract-eligibility.js");
    using contracts = vi.spyOn(manifest, "loadManifestContractSnapshot");
    using metadata = vi.spyOn(manifest, "loadManifestMetadataSnapshot");
    const pluginMetadata = await import("../plugins/plugin-metadata-snapshot.js");
    using authMetadata = vi.spyOn(pluginMetadata, "loadPluginMetadataSnapshot");
    const text = await notice("pixel.png");
    expect(missing).toHaveBeenCalledWith(
      expect.objectContaining({ allowSynchronousPolicyRead: false }),
    );
    expect(contracts).not.toHaveBeenCalled();
    expect(metadata).not.toHaveBeenCalled();
    expect(authMetadata).not.toHaveBeenCalled();
    expect(text).not.toContain("view_image");
  },
);

it("does not suggest a decision-only model that rejects generic image chat", async () => {
  const root = tempDirs.make("read-decision-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { tools, notice } = imageTools(root);
  const config = { agents: { defaults: { imageModel: { primary: "liquid-ai/d1" } } } };
  const { createEmptyAgentDiscoveryStores, resolveModelAsync } =
    await import("./embedded-agent-runner/model.js");
  const createStores = vi.fn(createEmptyAgentDiscoveryStores);
  const preparedModelRuntime = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir: root,
      config,
      metadataSnapshot: loadManifestMetadataSnapshot({ config, workspaceDir: root }),
      createStores,
    }),
    modelCatalog: {
      entries: [
        {
          id: "d1",
          name: "D1",
          provider: "liquid-ai",
          input: ["text", "image"] as ("text" | "image")[],
          inference: { chat: false },
        },
      ],
      routeVariants: [],
    },
  };
  const viewer = createImageTool({
    agentDir: root,
    workspaceDir: root,
    config,
    modelHasVision: false,
    fsPolicy: { workspaceOnly: true },
    preparedModelRuntime,
  });
  assert.isNotNull(viewer);
  finalizeAgentToolAvailability([...tools, viewer]);
  const text = await notice("pixel.png");
  expect(createStores).not.toHaveBeenCalled();
  await expect(
    resolveModelAsync("liquid-ai", "d1", root, config, {
      preparedModelRuntime,
      workspaceDir: root,
    }),
  ).rejects.toMatchObject({ code: "model_chat_unsupported" });
  expect(text).not.toContain("view_image");
});

it("does not resolve a donor transport to suggest a viewer for an unlisted model", async () => {
  const root = tempDirs.make("read-cold-transport-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { withViewer, notice } = imageTools(
    root,
    undefined,
    undefined,
    { maxBytes: 4096 },
    root,
    "proof/claude-haiku-4-5",
  );
  finalizeAgentToolAvailability(withViewer);
  const transport = await import("./embedded-agent-runner/model.provider-transport.js");
  using resolve = vi.spyOn(transport, "resolveProviderTransport").mockImplementation(() => {
    throw new Error("the read hint must not load provider transports");
  });
  expect(await notice("pixel.png")).not.toContain("view_image");
  expect(resolve).not.toHaveBeenCalled();
});

it("omits the hint when a transparent PNG cannot fit its compressed stream", async () => {
  const root = tempDirs.make("read-transparent-");
  const transparent = encodePngRgba(Buffer.from([0, 255, 0, 0]), 1, 1);
  await fs.writeFile(path.join(root, "pixel.png"), transparent);
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: 60 });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).not.toContain("view_image");
});

it("does not offer to re-encode a JPEG below its minimum header size", async () => {
  const root = tempDirs.make("read-small-jpeg-");
  await fs.writeFile(path.join(root, "pixel.jpg"), createTinyJpegBuffer());
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: 100 });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.jpg")).not.toContain("view_image");
});

it("still suggests a transparent PNG that fits without encoding", async () => {
  const root = tempDirs.make("read-transparent-");
  const transparent = encodePngRgba(Buffer.from([0, 255, 0, 0]), 1, 1);
  await fs.writeFile(path.join(root, "pixel.png"), transparent);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    maxBytes: transparent.length,
  });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).toContain("view_image");
});

it("checks the model output budget for a PNG that needs encoding", async () => {
  const root = tempDirs.make("read-model-png-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: 32 });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).not.toContain("view_image");
});

it.each([true, false])(
  "retains bundled side limits with a partial or absent prepared catalog (prepared=%s)",
  async (prepared) => {
    const root = tempDirs.make("read-manifest-gif-");
    const { tools, notice } = imageTools(root);
    const config = {
      agents: { defaults: { imageModel: { primary: "anthropic/claude-haiku-4-5" } } },
    };
    const viewer = withPluginMetadataSnapshotScope(
      loadManifestMetadataSnapshot({ config, workspaceDir: root }),
      () =>
        createImageTool({
          agentDir: root,
          workspaceDir: root,
          modelHasVision: false,
          config,
          fsPolicy: { workspaceOnly: true },
          preparedModelRuntime: prepared
            ? {
                ...createEmptyPreparedModelRuntimeFixture({
                  agentDir: root,
                  config,
                  metadataSnapshot: loadManifestMetadataSnapshot({ config, workspaceDir: root }),
                  createStores: () =>
                    expect.fail("checking local limits must not open a model store"),
                }),
                modelCatalog: {
                  entries: [
                    {
                      provider: "anthropic",
                      id: "claude-haiku-4-5",
                      name: "Haiku",
                      input: ["text", "image"],
                      mediaInput: { image: { preferredSidePx: 1024 } },
                    },
                  ],
                  routeVariants: [],
                },
              }
            : undefined,
        }),
      { config, workspaceDir: root, trustConfigIdentity: true },
    );
    assert.isNotNull(viewer);
    finalizeAgentToolAvailability([...tools, viewer]);
    const onePixelFrameOnLogicalScreen = Buffer.from(
      "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
      "base64",
    );
    onePixelFrameOnLogicalScreen.writeUInt16LE(1000, 8);
    onePixelFrameOnLogicalScreen.writeUInt16LE(1568, 6);
    await fs.writeFile(path.join(root, "fits.gif"), onePixelFrameOnLogicalScreen);
    onePixelFrameOnLogicalScreen.writeUInt16LE(1600, 6);
    await fs.writeFile(path.join(root, "wide.gif"), onePixelFrameOnLogicalScreen);
    const runtime = await import("./embedded-agent-runner/model.js");
    using resolve = vi.spyOn(runtime, "resolveModelAsync");
    expect(await notice("fits.gif")).toContain('view_image with {"path":"./fits.gif"}');
    expect(await notice("wide.gif")).not.toContain("view_image");
    expect(resolve).not.toHaveBeenCalled();
  },
);

it("uses local limits without starting provider resolution to suggest a GIF", async () => {
  const root = tempDirs.make("read-local-gif-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  await fs.writeFile(path.join(root, "local.gif"), gif);
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: gif.length });
  finalizeAgentToolAvailability(withViewer);
  const runtime = await import("./embedded-agent-runner/model.js");
  using resolve = vi.spyOn(runtime, "resolveModelAsync");
  expect(await notice("local.gif")).toContain('view_image with {"path":"./local.gif"}');
  expect(resolve).not.toHaveBeenCalled();
});
it("omits a static image hint when no viewer model is allowed", async () => {
  const root = tempDirs.make("read-denied-png-");
  await fs.writeFile(path.join(root, "pixel.png"), png);
  const { withViewer, notice } = imageTools(root, undefined, undefined, { maxBytes: 524288 });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("pixel.png")).toContain("view_image");
  const operatorRunAuthority = createTestOperatorAuthority({
    profileId: "text-reader",
    scopes: ["operator.write"],
    modelPolicy: { models: [], allows: (candidate) => candidate.model === "text" },
  });
  const hint = await runWithOperatorToolGatewayAuthority(
    { scopes: ["operator.write"], operatorRunAuthority, signal: new AbortController().signal },
    () => notice("pixel.png"),
  );
  expect(hint).not.toContain("view_image");
});

it("excludes a stricter fallback that the viewer cannot use for this operator", async () => {
  const root = tempDirs.make("read-fallback-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  await fs.writeFile(path.join(root, "fallback.gif"), gif);
  const { withViewer, notice } = imageTools(root, undefined, undefined, {
    maxBytes: gif.length,
    fallbackBytes: gif.length - 1,
  });
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("fallback.gif")).not.toContain("view_image");
  const operatorRunAuthority = createTestOperatorAuthority({
    profileId: "image-reader",
    scopes: ["operator.write"],
    modelPolicy: { models: [], allows: (candidate) => candidate.model === "vision" },
  });
  const hint = await runWithOperatorToolGatewayAuthority(
    { scopes: ["operator.write"], operatorRunAuthority, signal: new AbortController().signal },
    () => notice("fallback.gif"),
  );
  expect(hint).toContain('view_image with {"path":"./fallback.gif"}');
});

it("only suggests a GIF within the viewer's configured byte limit", async () => {
  const root = tempDirs.make("openclaw-read-image-");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  await fs.writeFile(path.join(root, "tiny.gif"), gif);
  const { withViewer, notice } = imageTools(root, undefined, (gif.length - 1) / (1024 * 1024));
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("tiny.gif")).not.toContain("view_image");
  const allowed = imageTools(root, undefined, gif.length / (1024 * 1024));
  finalizeAgentToolAvailability(allowed.withViewer);
  expect(await allowed.notice("tiny.gif")).toContain('view_image with {"path":"./tiny.gif"}');
});

it("omits the viewer hint for a nested bind outside the host workspace", async () => {
  const root = tempDirs.make("openclaw-read-workspace-");
  const photos = tempDirs.make("openclaw-read-photos-");
  const mounts: SandboxFsMount[] = [
    { hostRoot: root, containerRoot: "/workspace", writable: true, source: "workspace" },
    { hostRoot: photos, containerRoot: "/workspace/cache", writable: false, source: "bind" },
  ];
  const bridge = createSandboxFsBridgeFromResolver(
    (filePath, cwd) =>
      resolveSandboxFsPathWithMounts({
        filePath,
        cwd: cwd ?? root,
        defaultWorkspaceRoot: root,
        defaultContainerRoot: "/workspace",
        mounts,
      }),
    mounts,
  );
  await fs.writeFile(path.join(root, "pixel.png"), png);
  await fs.writeFile(path.join(photos, "pixel.png"), png);
  const { withViewer, notice } = imageTools(root, bridge);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice("/workspace/pixel.png")).toContain(
    'view_image with {"path":"/workspace/pixel.png"}',
  );
  expect(await notice("/workspace/cache/pixel.png")).not.toContain("view_image");
});

it("omits the hint when the viewer resolves a host path as another container file", async () => {
  const root = tempDirs.make("openclaw-read-overlap-");
  const pixel = path.join(root, "pixel.png");
  const other = path.join(root, "project", "pixel.png");
  await fs.mkdir(path.dirname(other));
  await fs.writeFile(pixel, png);
  const green = encodePngRgba(Buffer.from([0, 255, 0, 255]), 1, 1);
  await fs.writeFile(other, green);
  const workspace = createHostSandboxFsBridge(root);
  const bridge = createSandboxFsBridgeFromResolver(
    (filePath, cwd) =>
      workspace.resolvePath({
        filePath: filePath === pixel ? "/workspace/project/pixel.png" : filePath,
        cwd,
      }),
    workspace.pathMappings,
  );
  const filePath = "/workspace/pixel.png";
  expect(await bridge.readFile({ filePath })).toEqual(png);
  expect(await bridge.readFile({ filePath: pixel })).toEqual(green);
  const { withViewer, notice } = imageTools(root, bridge);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice(filePath)).not.toContain("view_image");
});

it.runIf(process.platform === "win32")(
  "suggests the workspace file after Windows drive conversion",
  async () => {
    const root = tempDirs.make("openclaw-read-mount-image-");
    await fs.writeFile(path.join(root, "pixel.png"), png);
    const { withViewer, notice } = imageTools(root);
    finalizeAgentToolAvailability(withViewer);
    const mounted =
      "/mnt/" + root.charAt(0).toLowerCase() + root.slice(2).replaceAll("\\", "/") + "/pixel.png";
    expect(await notice(mounted)).toContain('view_image with {"path":"./pixel.png"}');
  },
);

it("does not recommend the workspace viewer for a read from a sibling worktree", async () => {
  const fixture = await fs.realpath(tempDirs.make("openclaw-read-worktree-image-"));
  const root = await initializeGitFixture(fixture, "repo", "seed.txt", "fixture\n");
  const sibling = path.join(fixture, "sibling");
  await git(root, "worktree", "add", "--quiet", "--detach", sibling);
  const file = path.join(sibling, "pixel.png");
  await fs.writeFile(file, png);
  const { withViewer, notice } = imageTools(root);
  finalizeAgentToolAvailability(withViewer);
  expect(await notice(file)).not.toContain("view_image");
});
