import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGenerationModelRef } from "../../../packages/media-generation-core/src/model-ref.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { ImageGenerationProviderCapabilities } from "../../image-generation/types.js";
import * as liveModels from "../../media-generation/live-models.js";
import { resolveCapabilityModelCandidatesAsync } from "../../media-generation/runtime-shared.js";
import { assertLocalMediaAllowed } from "../../media/local-media-access.js";
import { getMediaDir } from "../../media/store.js";
import * as capabilityProviderRuntime from "../../plugins/capability-provider-runtime.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withEnvAsync } from "../../test-utils/env.js";
import type {
  VideoGenerationMode,
  VideoGenerationProviderCapabilities,
} from "../../video-generation/types.js";
import {
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "../auth-profiles/credential-fixtures.test-support.js";
import { createSandboxFsBridge } from "../sandbox/fs-bridge.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { createImageGenerateListActionResult } from "./image-generate-tool.actions.js";
import { createMediaGenerateProviderListActionResult } from "./media-generate-tool-actions-shared.js";
import {
  hasGenerationToolAvailability,
  hasGenerationToolAvailabilityAsync,
  loadMediaToolReferences,
  resolveGenerateAction,
  resolveCapabilityModelConfigForTool,
  resolveMediaToolReferenceAccess,
  resolveMediaToolSandboxConfig,
} from "./media-tool-shared.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function normalizeHostPath(value: string): string {
  return path.normalize(path.resolve(value));
}

const workspaceDir = path.join("/tmp", "openclaw-media-workspace");
function resolveReference(
  input: string,
  options: Partial<Parameters<typeof resolveMediaToolReferenceAccess>[0]>,
) {
  return resolveMediaToolReferenceAccess({ input, isDataUrl: false, workspaceDir, ...options });
}

function asyncProvider(id: string, defaultModel: string, aliases?: string[]) {
  return {
    id,
    defaultModel,
    aliases,
    isConfigured: () => {
      throw new Error("sync credentials must not run");
    },
    isConfiguredAsync: async () => true,
  };
}

it.each([
  [{}, "generate"],
  [{ action: "   " }, "generate"],
  [{ action: 1 }, "generate"],
  [{ action: " STATUS " }, "status"],
  [{ action: "list" }, "list"],
  [{ action: "invalid" }, /^action must be "generate", "status", or "list"$/],
] as const)("resolves or rejects %j", (args, expected) => {
  if (typeof expected === "string") {
    expect(resolveGenerateAction(args)).toBe(expected);
  } else {
    expect(() => resolveGenerateAction(args)).toThrowError(expected);
  }
});

describe("resolveMediaToolLocalRoots", () => {
  it.each([true, false])(
    "adds host-owned attachment roots (workspaceOnly=%s)",
    async (workspaceOnly) => {
      const attachmentRoot = path.join("/tmp", "openclaw-subagent-attachments");
      const { localRoots } = await resolveReference(path.join(attachmentRoot, "receipt.png"), {
        fsPolicy: { workspaceOnly, readOnlyRoots: [attachmentRoot] },
      });
      if (workspaceOnly) {
        expect(localRoots.map(normalizeHostPath)).toEqual(
          [getMediaDir(), workspaceDir, attachmentRoot].map(normalizeHostPath),
        );
      } else {
        expect(localRoots.map(normalizeHostPath)).toContain(normalizeHostPath(attachmentRoot));
      }
    },
  );

  it.each([
    { name: "host reads allowed", fsPolicy: { workspaceOnly: false }, allowed: true },
    {
      name: "admitted read denied",
      fsPolicy: { workspaceOnly: false },
      mediaHostReadAllowed: false,
      allowed: false,
    },
    { name: "workspace only", fsPolicy: { workspaceOnly: true }, allowed: false },
    { name: "no policy", fsPolicy: undefined, allowed: false },
  ])(
    "admits host files read may open ($name)",
    async ({ fsPolicy, allowed, mediaHostReadAllowed }) => {
      const hostDir = tempDirs.make("openclaw-host-image-");
      const imagePath = path.join(hostDir, "screenshot.png");
      await fs.writeFile(imagePath, "png");
      const { resolvedPath, localRoots } = await resolveReference(imagePath, {
        fsPolicy,
        mediaHostReadAllowed,
      });
      const access = assertLocalMediaAllowed(expectDefined(resolvedPath, "path"), localRoots);
      await (allowed
        ? expect(access).resolves.toBeUndefined()
        : expect(access).rejects.toThrow(/not under an allowed directory/));
    },
  );

  it("admits only the declared attachment mount in workspace-only sandboxes", async () => {
    const root = workspaceDir;
    const hostPath = path.join("/tmp", "openclaw-subagent-attachments");
    const mount = { hostPath, containerPath: "/openclaw/attachments" };
    const sandbox = resolveMediaToolSandboxConfig(
      {
        root,
        bridge: createSandboxFsBridge({
          sandbox: {
            ...createSandboxTestContext({
              overrides: {
                workspaceDir: root,
                agentWorkspaceDir: root,
                readOnlyResourceMounts: [mount],
              },
            }),
            backend: {
              runShellCommand: async () => {
                throw new Error("Path resolution must not execute backend commands");
              },
            },
          },
        }),
        readOnlyResourceMounts: [mount],
      },
      true,
    );

    await expect(
      resolveReference("/openclaw/attachments/receipt.png", { sandbox, workspaceDir: undefined }),
    ).resolves.toMatchObject({ resolvedPath: path.join(hostPath, "receipt.png") });
  });

  it("does not widen default local roots from media sources", async () => {
    const stateDir = path.join("/tmp", "openclaw-media-tool-roots-state");
    const picturesDir =
      process.platform === "win32" ? "C:\\Users\\peter\\Pictures" : "/Users/peter/Pictures";

    const { localRoots } = await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, () =>
      resolveReference(path.join(picturesDir, "photo.png"), {
        workspaceDir: path.join(stateDir, "workspace-agent"),
      }),
    );

    const normalizedRoots = localRoots.map(normalizeHostPath);
    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "workspace-agent")));
    expect(normalizedRoots).toContain(normalizeHostPath(path.join(stateDir, "workspace")));
    expect(normalizedRoots).not.toContain(normalizeHostPath(picturesDir));
    expect(normalizedRoots).not.toContain(normalizeHostPath("/"));
  });
});

describe("resolveMediaToolReferenceAccess", () => {
  const filePath = path.join(process.cwd(), "café reference image.png");
  it.each<{
    input: string;
    isDataUrl?: boolean;
    expected?: string | null;
    error?: RegExp | typeof URIError;
  }>([
    { input: pathToFileURL(filePath).href, expected: filePath },
    { input: "https://example.com/reference.png", expected: "https://example.com/reference.png" },
    { input: "media://inbound/a.png", expected: "media://inbound/a.png" },
    { input: "data:image/png;base64,cG5n", isDataUrl: true, expected: null },
    { input: "file://attacker/share.png", error: /remote hosts/i },
    { input: "file:///tmp/encoded%2Fseparator.png", error: /encode path separators/i },
    { input: "file:///tmp/malformed%ZZ.png", error: URIError },
  ])("resolves or rejects $input", async ({ input, isDataUrl = false, expected, error }) => {
    const result = resolveReference(input, { isDataUrl, workspaceDir: process.cwd() });
    if (error) {
      await expect(result).rejects.toThrow(error);
    } else {
      await expect(result).resolves.toMatchObject({ resolvedPath: expected });
    }
  });

  it.each(["image_generate", "video_generate", "music_generate"] as const)(
    "loads staged handles and parameterized inline images for %s references",
    async (toolName) => {
      const root = tempDirs.make("openclaw-media-tool-staged-");
      const stagedPath = "media/inbound/openclaw-staged-proof/input-file_upload.png";
      const fullPath = path.join(root, stagedPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      const imageBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2f7z8AAAAASUVORK5CYII=",
        "base64",
      );
      await fs.writeFile(fullPath, imageBytes);
      const dataUrl = `data:image/png;charset=utf-8;base64,${imageBytes.toString("base64")}`;
      const sandbox = resolveMediaToolSandboxConfig(
        {
          root,
          bridge: createHostSandboxFsBridge(root),
          stagedMediaPaths: new Map([["file_upload", stagedPath]]),
        },
        true,
      );

      const loaded = await loadMediaToolReferences({
        inputs: ["file_upload", dataUrl],
        toolName,
        expectedKind: "image",
        sandbox,
        workspaceDir: root,
        maxBytes: 1024,
        mapMedia: (media) => media.buffer,
      });

      expect(loaded).toMatchObject([
        { resolvedInput: "file_upload", rewrittenFrom: "file_upload" },
        { resolvedInput: dataUrl, source: imageBytes },
      ]);
    },
  );
});

it("orders async provider defaults by canonical aliases without synchronous credentials", async () => {
  expect(
    await resolveCapabilityModelConfigForTool({
      cfg: {
        agents: { defaults: { model: { primary: "media-alias/gpt-5.5" } } },
      },
      providers: [
        asyncProvider("fal", "fal-ai/minimax/video-01-live"),
        asyncProvider("openai", "sora-2", ["media-alias"]),
      ],
    }),
  ).toEqual({
    primary: "openai/sora-2",
    fallbacks: ["fal/fal-ai/minimax/video-01-live"],
  });
});

it("gives the tool preflight and the generation runtime the same first provider", async () => {
  const cfg: OpenClawConfig = {
    agents: {
      defaults: {
        model: { primary: "fast" },
        models: { "fal/fal-chat": { alias: "fast" } },
      },
    },
  };
  const providers = [
    asyncProvider("fal", "fal-ai/flux/dev"),
    asyncProvider("openai", "gpt-image-2"),
  ];
  const tool = await resolveCapabilityModelConfigForTool({ cfg, providers });
  const runtime = await resolveCapabilityModelCandidatesAsync({
    cfg,
    modelConfig: undefined,
    parseModelRef: parseGenerationModelRef,
    listProviders: () => providers,
  });
  expect(tool?.primary).toBe("fal/fal-ai/flux/dev");
  expect(runtime.map((ref) => `${ref.provider}/${ref.model}`)).toEqual([
    tool?.primary,
    ...(tool?.fallbacks ?? []),
  ]);
});

describe("hasGenerationToolAvailability", () => {
  const configuredCredentials: OpenClawConfig = {
    models: {
      providers: {
        "local-image": { baseUrl: "https://example.com/v1", apiKey: "sk-configured", models: [] }, // pragma: allowlist secret
      },
    },
  };
  it.each<{
    name: string;
    cfg?: OpenClawConfig;
    isConfigured?: () => boolean;
    expected: boolean;
  }>([
    { name: "config-backed auth", cfg: configuredCredentials, expected: true },
    {
      name: "provider denial overrides config auth",
      cfg: configuredCredentials,
      isConfigured: () => false,
      expected: false,
    },
    { name: "auth-free configured provider", isConfigured: () => true, expected: true },
  ])("honors $name", async ({ cfg, isConfigured, expected }) => {
    const provider = { id: "local-image", defaultModel: "workflow", isConfigured };
    const params = {
      cfg,
      providers: [provider],
      providerKey: "imageGenerationProviders" as const,
    };
    expect([
      hasGenerationToolAvailability(params),
      await hasGenerationToolAvailabilityAsync(params),
    ]).toEqual([expected, expected]);
    if (cfg && isConfigured) {
      expect(await resolveCapabilityModelConfigForTool(params)).toBeNull();
    }
  });
});

it("awaits provider readiness and reports an unavailable async provider accurately", async () => {
  const isConfigured = vi.fn(() => {
    throw new Error("sync credentials must not run");
  });
  const result = await createMediaGenerateProviderListActionResult({
    kind: "image_generation",
    emptyText: "none",
    providers: [
      {
        id: "async-images",
        capabilities: {},
        isConfigured,
        isConfiguredAsync: async () => false,
      },
    ],
    listModes: () => ["generate"],
    summarizeCapabilities: () => "",
  });
  expect(result.details.providers).toEqual([
    expect.objectContaining({ id: "async-images", configured: false }),
  ]);
  expect(result.content[0]?.text).toContain("configured: no");
  expect(isConfigured).not.toHaveBeenCalled();
});

it.each(["image_generation", "music_generation", "video_generation"] as const)(
  "explains a plan-only sign-in for %s until a compatible credential is available",
  async (kind) => {
    const list = (configured: boolean, provider = "google") =>
      createMediaGenerateProviderListActionResult({
        kind,
        emptyText: "none",
        providers: [{ id: "google", capabilities: {}, isConfiguredAsync: async () => configured }],
        authStore: createAuthProfileStoreFixture({
          "private:plan": createOAuthRefreshCredential({ provider }),
        }),
        listModes: () => ["generate"],
        summarizeCapabilities: () => "",
      });
    const unavailable = await list(false);
    expect(unavailable.content[0]?.text).toMatch(/Google AI Ultra.*Gemini API key/);
    expect(unavailable.content[0]?.text).not.toContain("private:plan");
    const unrelated = await list(false, "other");
    expect(unrelated.content[0]?.text).not.toContain("Google AI Ultra");
    const ready = await list(true);
    expect(ready.content[0]?.text).not.toContain("Google AI Ultra");
  },
);

describe("action=list with a provider live catalog", () => {
  const liveCatalog = vi.fn();
  const registry = {
    modelCatalogProviders: [
      { provider: { provider: "openrouter", kinds: ["image_generation"], liveCatalog } },
    ],
  } as unknown as PluginRegistry;
  const list = () =>
    createMediaGenerateProviderListActionResult({
      kind: "image_generation",
      emptyText: "none",
      cfg: {
        models: {
          providers: {
            openrouter: { baseUrl: "https://example.test", apiKey: "sk-or-test", models: [] },
          },
        },
      }, // pragma: allowlist secret
      providers: [
        {
          id: "openrouter",
          defaultModel: "example/image",
          models: ["example/image"],
          capabilities: {},
        },
      ],
      listModes: () => ["generate"],
      summarizeCapabilities: () => "",
    });
  afterEach(() => vi.restoreAllMocks());

  it("shows the live ids as the full list, and examples when the live list fails", async () => {
    vi.spyOn(capabilityProviderRuntime, "resolvePluginCapabilityProviders").mockImplementation(
      (_params, onSelectedRegistry) => {
        onSelectedRegistry?.(registry);
        return [];
      },
    );
    liveCatalog.mockImplementation(async (ctx) =>
      ctx.resolveProviderApiKey("openrouter").discoveryApiKey === "sk-or-test"
        ? [
            { kind: "image_generation", provider: "openrouter", model: "live/a", source: "live" },
            { kind: "image_generation", provider: "openrouter", model: "live/b", source: "live" },
          ]
        : null,
    );
    const live = await list();
    expect(live.content[0]?.text).toContain("  models: live/a, live/b");
    expect(live.content[0]?.text).not.toContain("not a full list");
    expect(live.details.providers).toEqual([
      expect.objectContaining({ models: ["live/a", "live/b"], complete: true }),
    ]);

    liveCatalog.mockRejectedValue(new Error("HTTP 503"));
    const fallback = await list();
    expect(fallback.content[0]?.text).toContain("  examples: example/image");
    expect(fallback.content[0]?.text).toContain("not a full list");
    expect(fallback.details.providers).toEqual([
      expect.objectContaining({ models: ["example/image"], complete: false }),
    ]);
  });
});

it.each([false, true])(
  "lists effective image examples and fallback catalog rows once (custom=%s)",
  async (custom) => {
    using liveCatalog = vi.spyOn(liveModels, "listLiveGenerationModels");
    liveCatalog.mockResolvedValue(undefined);
    const models = ["flash", "pro", "flash-preview", "pro-preview"];
    const result = await createImageGenerateListActionResult({
      cfg: custom
        ? {
            models: {
              providers: { openrouter: { baseUrl: "https://custom.example.test/v1", models: [] } },
            },
          }
        : {},
      providers: [
        {
          id: "openrouter",
          defaultModel: "flash",
          models,
          resolveModelAlias: (model, cfg) =>
            cfg.models?.providers?.openrouter?.baseUrl ? model : model.replace(/-preview$/, ""),
          capabilities: { generate: {}, edit: { enabled: false } },
          isConfiguredAsync: async () => true,
          generateImage: vi.fn(),
        },
      ],
    });
    const expected = custom ? models : ["flash", "pro"];
    expect(result.content[0]?.text.split("\n").find((line) => line.startsWith("  examples:"))).toBe(
      `  examples: ${expected.join(", ")}`,
    );
    expect(result.details.providers).toEqual([
      expect.objectContaining({
        models: expected,
        complete: false,
        catalog: expected.map((model) => expect.objectContaining({ model })),
      }),
    ]);
    expect(models).toHaveLength(4);
  },
);

it("lists live image modes as declared, even when capabilities imply generation", async () => {
  const row = { kind: "image_generation", provider: "clawrouter", source: "live" } as const;
  const capabilities: ImageGenerationProviderCapabilities = {
    generate: { maxCount: 2 },
    edit: { enabled: true, maxCount: 2 },
  };
  using liveCatalog = vi.spyOn(liveModels, "listLiveGenerationModels");
  liveCatalog.mockResolvedValue([
    { ...row, model: "openai/gpt-image-2.5-flare", modes: ["edit"], capabilities },
    { ...row, model: "fixture/no-modes", modes: [], capabilities },
    { ...row, model: "fixture/modes-only", modes: ["generate"] },
    { ...row, model: "fixture/reordered", modes: ["edit", "generate"], capabilities },
  ]);

  const result = await createImageGenerateListActionResult({
    providers: [
      {
        id: "clawrouter",
        capabilities: { generate: { maxCount: 10 }, edit: { enabled: true, maxCount: 10 } },
        isConfiguredAsync: async () => true,
        generateImage: vi.fn(),
      },
    ],
  });
  const lines = result.content[0]?.text.split("\n") ?? [];
  expect(lines.find((line) => line.startsWith("  models:"))).toContain("fixture/reordered");
  expect(lines.filter((line) => line.startsWith("  model "))).toEqual([
    "  model openai/gpt-image-2.5-flare: modes=edit",
    "  model fixture/no-modes: modes=none",
    "  model fixture/modes-only: modes=generate",
  ]);
});

describe("action=list with a live video catalog that declares per-model capabilities", () => {
  const union: VideoGenerationProviderCapabilities = {
    generate: { maxVideos: 1, maxDurationSeconds: 8 },
    imageToVideo: { enabled: true, maxVideos: 1, maxInputImages: 4, maxDurationSeconds: 8 },
    videoToVideo: { enabled: false },
  };
  const referenceless: VideoGenerationProviderCapabilities = {
    generate: { maxVideos: 1, maxDurationSeconds: 8 },
    imageToVideo: { enabled: false, maxVideos: 1, maxDurationSeconds: 8 },
    videoToVideo: { enabled: false },
  };
  const narrowerNumbers: VideoGenerationProviderCapabilities = {
    generate: { maxVideos: 1, maxDurationSeconds: 5 },
    imageToVideo: { enabled: true, maxVideos: 1, maxInputImages: 1, maxDurationSeconds: 5 },
    videoToVideo: { enabled: false },
  };
  const listModes = (provider: {
    capabilities: VideoGenerationProviderCapabilities;
  }): VideoGenerationMode[] =>
    provider.capabilities.imageToVideo?.enabled ? ["generate", "imageToVideo"] : ["generate"];
  const summarizeCapabilities = (
    provider: { capabilities: VideoGenerationProviderCapabilities },
    options?: { modes?: readonly string[]; includeModes?: boolean },
  ) => {
    const supportedModes = options?.modes ?? listModes(provider);
    const active = [
      provider.capabilities.generate,
      supportedModes.includes("imageToVideo") && provider.capabilities.imageToVideo?.enabled
        ? provider.capabilities.imageToVideo
        : undefined,
    ].filter((entry) => entry !== undefined);
    const maxInputImages = active
      .map((entry) => entry.maxInputImages)
      .find((value) => typeof value === "number");
    return [
      options?.includeModes !== false && supportedModes.length > 0
        ? `modes=${supportedModes.join("/")}`
        : null,
      maxInputImages ? `maxInputImages=${maxInputImages}` : null,
    ]
      .filter(Boolean)
      .join(", ");
  };
  const liveCatalog = vi.fn();
  const registry = {
    modelCatalogProviders: [
      { provider: { provider: "openrouter", kinds: ["video_generation"], liveCatalog } },
    ],
  } as unknown as PluginRegistry;

  const list = (
    models: Array<{ model: string; capabilities: VideoGenerationProviderCapabilities }>,
  ) => {
    liveCatalog.mockResolvedValue(
      models.map((entry) => ({
        kind: "video_generation",
        provider: "openrouter",
        model: entry.model,
        source: "live",
        capabilities: entry.capabilities,
      })),
    );
    return createMediaGenerateProviderListActionResult({
      kind: "video_generation",
      emptyText: "none",
      cfg: {
        models: {
          providers: {
            openrouter: { baseUrl: "https://example.test", apiKey: "sk-or-test", models: [] },
          },
        },
      }, // pragma: allowlist secret
      providers: [{ id: "openrouter", capabilities: union }],
      listModes,
      summarizeCapabilities,
    });
  };
  afterEach(() => vi.restoreAllMocks());

  it("keeps the model-visible list in step with what the runtime resolves per model", async () => {
    vi.spyOn(capabilityProviderRuntime, "resolvePluginCapabilityProviders").mockImplementation(
      (_params, onSelectedRegistry) => {
        onSelectedRegistry?.(registry);
        return [];
      },
    );
    const result = await list([
      { model: "vid/same-as-provider", capabilities: union },
      { model: "vid/fewer-images", capabilities: narrowerNumbers },
      { model: "vid/no-reference", capabilities: referenceless },
    ]);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("  capabilities: modes=generate/imageToVideo, maxInputImages=4");
    expect(text).not.toContain("  model vid/same-as-provider:");
    expect(text).not.toContain("  model vid/fewer-images:");
    expect(text).toContain("  model vid/no-reference: modes=generate");
  });
});
