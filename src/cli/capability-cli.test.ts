import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/config.js";
import { coerceConfig, resolveConfigForRead } from "../config/io.read-helpers.js";
import { setConfigResolutionFacts } from "../config/resolution-facts.js";
import type { inspectLocalAudioSelection } from "../media-understanding/local-audio.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import {
  interruptCapability,
  registerEmbeddingCapabilityCliTests,
} from "./capability-cli.embedding.test-support.js";
import { registerCapabilityCli } from "./capability-cli.js";
import { registerMediaPathCapabilityCliTests } from "./capability-cli.media-paths.test-support.js";
import {
  invalidModelRunOptionCases,
  preparedModel,
  runCap,
  runCapability,
  runCapabilityWithParentAgent,
  runModelAuthWithAgent,
} from "./capability-cli.test-harness.js";
import { registerVideoOutputCapabilityCliTests } from "./capability-cli.video-output.test-support.js";
import { ExpectedCliError } from "./expected-cli-error.js";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yf7kAAAAASUVORK5CYII=";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function primeOpenAiAuthProfile(mode: "api-key" | "token" = "api-key"): void {
  mocks.resolveApiKeyForProviderCore.mockResolvedValueOnce({
    apiKey: mode === "token" ? "profile-openai-token" : "profile-openai-key",
    source: mode === "token" ? "profile:openai:token" : "profile:openai:qa",
    mode,
  });
}

type LocalAudioSelection = Awaited<ReturnType<typeof inspectLocalAudioSelection>>;

const closeEmbeddingProviderMock = vi.hoisted(() => vi.fn(async () => {}));
const mocks = await vi.hoisted(async () => ({
  runtime: (await import("./test-runtime-mock.js")).createInertRuntime(vi),
  loadConfig: vi.fn(() => ({})),
  setRuntimeConfigSnapshot: vi.fn(),
  loadAuthProfileStoreForRuntime: vi.fn<
    typeof import("../agents/auth-profiles.js").loadAuthProfileStoreForRuntime
  >(() => ({ version: 1, profiles: {}, order: {} })),
  listProfilesForProvider: vi.fn<
    typeof import("../agents/auth-profiles.js").listProfilesForProvider
  >(() => []),
  resolveApiKeyForProviderCore: vi.fn<
    typeof import("../agents/model-auth.js").resolveApiKeyForProviderCore
  >(async () => {
    throw new Error("no auth profile");
  }),
  resolveAgentDir: vi.fn((_cfg: unknown, agentId: string) => `/tmp/agent-${agentId}`),
  resolveAgentConfig: vi.fn<typeof import("../agents/agent-scope.js").resolveAgentConfig>(
    () => ({}),
  ),

  resolveMemorySearchConfig: vi.fn<
    typeof import("../agents/memory-search.js").resolveMemorySearchConfig
  >(() => null),
  loadModelCatalog: vi.fn<
    typeof import("../agents/prepared-model-catalog.js").readPreparedModelCatalog
  >(async () => [{ id: "gpt-5.4", provider: "openai", name: "GPT-5.4" }]),
  releaseSimpleCompletion: vi.fn(),
  acquireSimpleCompletionModelForAgent: vi.fn(async () =>
    preparedModel({ release: mocks.releaseSimpleCompletion }),
  ),
  completeWithPreparedSimpleCompletionModel: vi.fn(
    async (_params: { options?: { signal?: AbortSignal } }) => ({
      content: [{ type: "text", text: "local reply" }],
    }),
  ),
  callGateway: vi.fn(async ({ method }: { method: string; signal?: AbortSignal }) => {
    if (method === "tts.status") {
      return { enabled: true, provider: "openai" };
    }
    if (method === "tts.convert") {
      return {
        audioPath: "/tmp/gateway-tts.mp3",
        provider: "openai",
        outputFormat: "mp3",
        voiceCompatible: false,
      };
    }
    if (method === "agent") {
      return {
        result: {
          payloads: [{ text: "gateway reply" }],
          meta: { agentMeta: { provider: "anthropic", model: "claude-sonnet-4-6" } },
        },
      };
    }
    return {};
  }),
  describeImageFile: vi.fn<typeof import("../media-understanding/runtime.js").describeImageFile>(
    async () => ({
      text: "friendly lobster",
      provider: "openai",
      model: "gpt-4.1-mini",
    }),
  ),
  prepareImageDescriptionInput: vi.fn(async () => ({
    buffer: Buffer.from("image"),
    fileName: "photo.jpg",
    mime: "image/jpeg",
  })),
  describePreparedImageWithModel: vi.fn<
    typeof import("../media-understanding/runtime.js").describePreparedImageWithModel
  >(async () => ({
    text: "friendly lobster",
    model: "gpt-4.1-mini",
  })),
  generateImage: vi.fn(),
  listRuntimeImageGenerationProviders: vi.fn(() => []),
  generateVideo: vi.fn(),
  describeVideoFile: vi.fn<typeof import("../media-understanding/runtime.js").describeVideoFile>(
    async () => ({ text: "friendly lobster" }),
  ),
  listRuntimeVideoGenerationProviders: vi.fn(() => []),
  transcribeAudioFile: vi.fn<
    typeof import("../media-understanding/runtime.js").transcribeAudioFile
  >(async () => ({ text: "meeting notes" })),
  runMediaFileWithModel:
    vi.fn<typeof import("../media-understanding/runtime.js").runMediaFileWithModel>(),
  textToSpeech: vi.fn(async () => ({
    success: true,
    audioPath: "/tmp/tts-source.mp3",
    provider: "openai",
    outputFormat: "mp3",
    voiceCompatible: false,
    attempts: [],
  })),
  updateTtsPrefsAsync: vi.fn(),
  getTtsProviderAsync: vi.fn(() => "openai"),
  listSpeechProviders: vi.fn(() => []),
  resolveTtsConfig: vi.fn(() => ({ providerConfigs: {} })),
  resolveExplicitTtsOverridesAsync: vi.fn(async () => ({})),
  getProviderEnvVarsCore: vi.fn((providerId: string) => [
    `${providerId.toUpperCase().replaceAll("-", "_")}_API_KEY`,
  ]),
  embedBatch: vi.fn(
    async (inputs: unknown[], options?: { inputType?: string; signal?: AbortSignal }) =>
      inputs.map(() => (options?.inputType === "document" ? [0.1, 0.2] : [9, 9])),
  ),
  createEmbeddingProvider: vi.fn(async () => ({
    provider: {
      id: "openai",
      model: "text-embedding-3-small",
      embed: async () => [0.1, 0.2],
      embedBatch: (...args: Parameters<typeof mocks.embedBatch>) => mocks.embedBatch(...args),
      close: closeEmbeddingProviderMock,
    },
  })),
  listMemoryEmbeddingProviders: vi.fn(() => [
    { id: "openai", defaultModel: "text-embedding-3-small", transport: "remote" },
  ]),
  getMemoryEmbeddingProvider: vi.fn<
    typeof import("../plugins/memory-embedding-provider-runtime.js").getMemoryEmbeddingProvider
  >(() => undefined),
  listEmbeddingProviders: vi.fn(() => []),
  buildMediaUnderstandingRegistry: vi.fn(() => new Map()),
  inspectLocalAudioSelection: vi.fn<() => Promise<LocalAudioSelection>>(async () => ({
    candidates: [],
    entries: [],
  })),
  convertHeicToJpeg: vi.fn(async () => Buffer.from("jpeg-normalized")),
  listWebSearchProvidersAsync: vi.fn<
    typeof import("../web-search/runtime.js").listWebSearchProvidersAsync
  >(async () => []),
  isWebSearchProviderConfigured: vi.fn<
    typeof import("../web-search/runtime.js").isWebSearchProviderConfigured
  >(() => false),
  isWebFetchProviderConfigured: vi.fn(() => false),
  getMemoryEmbeddingCommandSecretTargetIds: vi.fn(() => new Set(["models.providers.*.apiKey"])),
  getTtsCommandSecretTargetIds: vi.fn(() => new Set(["models.providers.*.apiKey"])),
  getCapabilityWebSearchCommandSecretTargets: vi.fn(() => ({ targetIds: new Set<string>() })),
  getCapabilityWebFetchCommandSecretTargets: vi.fn(() => ({ targetIds: new Set<string>() })),
  resolveCommandConfigWithSecrets: vi.fn(
    async ({ config }: { config: Record<string, unknown> }) => ({
      resolvedConfig: config,
      effectiveConfig: config,
      diagnostics: [],
    }),
  ),
  modelsStatusCommand: vi.fn(
    async (_opts: unknown, runtime: { log: (...args: unknown[]) => void }) => {
      runtime.log(JSON.stringify({ ok: true, providers: [{ id: "openai" }] }));
    },
  ),
  modelsAuthLoginCommand: vi.fn(),
}));

vi.mock("../runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime.js")>()),
  defaultRuntime: mocks.runtime,
  writeRuntimeJson: (runtime: { writeJson: (value: unknown) => void }, value: unknown) =>
    runtime.writeJson(value),
}));

vi.mock("../secrets/provider-env-vars.js", () => ({
  getProviderEnvVarsCore: mocks.getProviderEnvVarsCore,
  resolveProviderAuthLookupMaps: () => ({
    aliasMap: {},
    envCandidateMap: {},
    authEvidenceMap: {},
  }),
}));

// mock-isolation: Capability commands use fixture config and snapshot publication without host state.
vi.mock("../config/config.js", async () => {
  const { createTestConfigReadMocks } = await import("../commands/test-runtime-config-helpers.js");
  return {
    getRuntimeConfigSnapshot: () => null,
    getRuntimeConfigSourceSnapshot: () => null,
    ...createTestConfigReadMocks(mocks, "loadConfig"),
    setRuntimeConfigSnapshot: mocks.setRuntimeConfigSnapshot,
  };
});

vi.mock("./command-config-resolution.js", () => ({
  resolveCommandConfigWithSecrets: mocks.resolveCommandConfigWithSecrets,
}));

// mock-isolation: Web, memory and TTS command wiring uses fixture discovery targets.
vi.mock("./command-secret-targets.js", () => ({
  getCapabilityWebFetchCommandSecretTargets: mocks.getCapabilityWebFetchCommandSecretTargets,
  getCapabilityWebSearchCommandSecretTargets: mocks.getCapabilityWebSearchCommandSecretTargets,
  getMemoryEmbeddingCommandSecretTargetIds: mocks.getMemoryEmbeddingCommandSecretTargetIds,
  getTtsCommandSecretTargetIds: mocks.getTtsCommandSecretTargetIds,
}));

vi.mock("./capability-cli/local-account-secrets.js", () => ({
  prepareLocalCapabilityAccountSecrets: vi.fn(async () => {}),
}));

// mock-isolation: CLI cases supply per-test agent config overrides without operator agent state.
vi.mock("../agents/agent-scope.js", () => ({
  resolveDefaultAgentId: () => "main",
  resolveAgentDir: mocks.resolveAgentDir,
  resolveAgentConfig: mocks.resolveAgentConfig,
  resolveAgentEffectiveModelPrimary: (
    cfg: {
      agents?: {
        defaults?: { model?: string };
        entries?: Record<string, { model?: string }>;
      };
    },
    agentId: string,
  ) => cfg.agents?.entries?.[agentId]?.model ?? cfg.agents?.defaults?.model,
  resolveAgentModelFallbacksOverride: () => [],
}));

vi.mock("../agents/prepared-model-catalog.js", () => ({
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  readPreparedModelCatalog: mocks.loadModelCatalog,
}));

vi.mock("../agents/simple-completion-runtime.js", () => ({
  acquireSimpleCompletionModelForAgent: mocks.acquireSimpleCompletionModelForAgent,
  completeWithPreparedSimpleCompletionModel: mocks.completeWithPreparedSimpleCompletionModel,
}));

// mock-isolation: Capability routing uses fixture profiles, never operator credential discovery.
vi.mock("../agents/auth-profiles.js", () => ({
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
  loadAuthProfileStoreForRuntimeAsync: async (
    ...args: Parameters<typeof mocks.loadAuthProfileStoreForRuntime>
  ) => mocks.loadAuthProfileStoreForRuntime(...args),
  listProfilesForProvider: mocks.listProfilesForProvider,
}));

vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProviderCore: mocks.resolveApiKeyForProviderCore,
}));

vi.mock("../agents/auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles/store-runtime.js")>()),
  ensureAuthProfileStoreWithoutExternalProfilesAsync: vi.fn(async () => ({
    version: 1,
    profiles: {},
  })),
}));

// mock-isolation: CLI tests resolve provider-only embedding routes with fixture memory config.
vi.mock("../agents/memory-search.js", () => ({
  resolveMemorySearchConfig: mocks.resolveMemorySearchConfig,
  resolveMemorySearchProviderId: (provider?: string) => {
    const normalized = provider?.trim().toLowerCase();
    if (normalized === "none") {
      return "none";
    }
    return normalized && normalized !== "auto" ? normalized : "openai";
  },
  isSameMemorySearchProvider: (left?: string, right?: string) => {
    const canonical = (provider?: string) => {
      const normalized = provider?.trim().toLowerCase();
      const resolved = normalized && normalized !== "auto" ? normalized : "openai";
      return resolved === "google" ? "gemini" : resolved;
    };
    return canonical(left) === canonical(right);
  },
}));

vi.mock("../commands/models/auth.js", () => ({
  modelsAuthLoginCommand: mocks.modelsAuthLoginCommand,
}));

vi.mock("../commands/models/list.status-command.js", () => ({
  modelsStatusCommand: mocks.modelsStatusCommand,
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: mocks.callGateway,
  randomIdempotencyKey: () => "run-1",
}));

// mock-isolation: Media CLI cases use fixture results without provider uploads or credential lookup.
vi.mock("../media-understanding/runtime.js", () => ({
  describeImageFile: mocks.describeImageFile,
  prepareImageDescriptionInput: mocks.prepareImageDescriptionInput,
  describePreparedImageWithModel: mocks.describePreparedImageWithModel,
  describeVideoFile: mocks.describeVideoFile,
  transcribeAudioFile: mocks.transcribeAudioFile,
  runMediaFileWithModel: mocks.runMediaFileWithModel,
}));

vi.mock("../media-understanding/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media-understanding/provider-registry.js")>()),
  buildMediaUnderstandingRegistry: mocks.buildMediaUnderstandingRegistry,
}));

vi.mock("../media-understanding/local-audio.js", () => ({
  inspectLocalAudioSelection: mocks.inspectLocalAudioSelection,
}));

vi.mock("../media/media-services.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/media-services.js")>();
  return {
    ...actual,
    convertHeicToJpeg: mocks.convertHeicToJpeg,
  };
});

// mock-isolation: CLI tests capture adapter metadata without loading the plugin capability registry.
vi.mock("../plugins/memory-embedding-provider-runtime.js", () => ({
  getMemoryEmbeddingProvider: mocks.getMemoryEmbeddingProvider,
  listRegisteredMemoryEmbeddingProviderAdapters: mocks.listMemoryEmbeddingProviders,
}));

vi.mock("../plugins/embedding-provider-runtime.js", () => ({
  listEmbeddingProviders: mocks.listEmbeddingProviders,
}));

vi.mock("../plugin-sdk/memory-core-bundled-runtime.js", () => ({
  createEmbeddingProvider: mocks.createEmbeddingProvider,
}));

vi.mock("../image-generation/runtime.js", () => ({
  generateImage: (...args: unknown[]) => mocks.generateImage(...args),
  listRuntimeImageGenerationProviders: mocks.listRuntimeImageGenerationProviders,
}));

vi.mock("../video-generation/runtime.js", () => ({
  generateVideo: mocks.generateVideo,
  listRuntimeVideoGenerationProviders: mocks.listRuntimeVideoGenerationProviders,
}));

// mock-isolation: TTS CLI cases use fixture preferences and synthesis without machine-state bindings.
vi.mock("../tts/tts.js", () => ({
  getTtsPersona: vi.fn(() => undefined),
  getTtsProviderAsync: mocks.getTtsProviderAsync,
  listTtsPersonas: vi.fn(() => []),
  listSpeechVoices: vi.fn(async () => []),
  resolveTtsConfig: mocks.resolveTtsConfig,
  resolveTtsPrefsPathAsync: vi.fn(async () => "/tmp/tts.json"),
  resolveExplicitTtsOverridesAsync: mocks.resolveExplicitTtsOverridesAsync,
  textToSpeech: mocks.textToSpeech,
}));

vi.mock("../tts/tts-settings-write-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tts/tts-settings-write-worker.js")>()),
  updateTtsPrefsAsync: mocks.updateTtsPrefsAsync,
}));

vi.mock("../tts/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tts/provider-registry.js")>()),
  canonicalizeSpeechProviderId: vi.fn((provider: string) => provider),
  listSpeechProviders: mocks.listSpeechProviders,
}));

// mock-isolation: Command routing uses fixture providers without the auth and plugin runtime graph.
vi.mock("../web-search/runtime.js", () => ({
  listWebSearchProvidersAsync: mocks.listWebSearchProvidersAsync,
  isWebSearchProviderConfigured: mocks.isWebSearchProviderConfigured,
  runWebSearch: vi.fn(),
}));

vi.mock("../web-fetch/runtime.js", () => ({
  listWebFetchProviders: vi.fn(() => []),
  isWebFetchProviderConfigured: mocks.isWebFetchProviderConfigured,
  resolveWebFetchDefinition: vi.fn(),
}));

// mock-isolation: CLI routing uses fixture fetch results without the network, cache, and secret-owner runtime.
vi.mock("../agents/tools/web-fetch.js", () => ({
  createWebFetchTool: vi.fn(),
}));

describe("capability cli", () => {
  it.each([
    {
      root: "infer",
      args: ["image", "edit", "--prompt", "crop the image"],
      option: "--file <path>",
    },
    { root: "capability", args: ["image", "describe-many"], option: "--file <path>" },
    { root: "infer", args: ["embedding", "create"], option: "--text <text>" },
  ])(
    "rejects missing required repeatable input for $root $args",
    async ({ root, args, option }) => {
      const argv = [root, ...args, "--json"];
      const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
      await registerCapabilityCli(program, ["node", "openclaw", ...argv]);

      await expect(
        program.parseAsync(argv, { from: "user" }).then(() => undefined),
      ).rejects.toMatchObject({
        code: "commander.missingMandatoryOptionValue",
        message: `error: required option '${option}' not specified`,
      });
      expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
      expect(mocks.generateImage).not.toHaveBeenCalled();
      expect(mocks.describeImageFile).not.toHaveBeenCalled();
      expect(mocks.createEmbeddingProvider).not.toHaveBeenCalled();
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    },
  );

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const { runtime, ...functions } = mocks;
    for (const mock of Object.values(runtime)) {
      mock.mockClear();
    }
    for (const mock of Object.values(functions)) {
      mock.mockReset();
    }
    closeEmbeddingProviderMock.mockReset();
  });

  const runModelProbe = (...args: string[]) =>
    runCapability("model", "run", "--prompt", "hello", ...args, "--json");
  const convertTts = (...args: string[]) =>
    runCapability("tts", "convert", "--text", "hello", ...args, "--json");
  const generateVideo = (...args: string[]) =>
    runCapability("video", "generate", "--prompt", "friendly lobster", ...args, "--json");
  const generateImage = (...args: string[]) =>
    runCapability("image", "generate", "--prompt", "friendly lobster", ...args, "--json");

  type GatewayCall = {
    clientName?: unknown;
    method?: unknown;
    mode?: unknown;
    params?: Record<string, unknown>;
    scopes?: unknown;
  };
  type CompletionCall = {
    context?: {
      messages?: Array<{ content?: unknown; role?: unknown }>;
      systemPrompt?: unknown;
    };
    options?: { reasoning?: unknown; signal?: AbortSignal };
  };
  type ImageDescribeParams = {
    agentId?: string;
    agentDir?: string;
    filePath?: string;
    mediaUrl?: string;
    model?: unknown;
    prompt?: unknown;
    provider?: unknown;
    timeoutMs?: unknown;
  };

  function callArg<T>(mock: { mock: { calls: T[][] } }, index = 0): T | undefined {
    return mock.mock.calls[index]?.[0];
  }
  const firstGatewayCall = () => callArg<GatewayCall>(mocks.callGateway);
  const firstCompletionCall = () =>
    callArg<CompletionCall>(mocks.completeWithPreparedSimpleCompletionModel);
  const firstPreparedModelParams = () =>
    callArg<Record<string, unknown>>(mocks.acquireSimpleCompletionModelForAgent);
  const firstJsonOutput = () => callArg<Record<string, unknown>>(mocks.runtime.writeJson);
  const imageDescribeCall = (index = 0) => mocks.describeImageFile.mock.calls[index]?.[0];
  const firstImagePrepareCall = () =>
    callArg<ImageDescribeParams>(mocks.prepareImageDescriptionInput);
  const firstImageDescribeWithModelCall = () =>
    mocks.describePreparedImageWithModel.mock.calls[0]?.[0];
  const firstImageGenerationCall = () => callArg<Record<string, unknown>>(mocks.generateImage);
  const firstVideoGenerationCall = () => callArg<Record<string, unknown>>(mocks.generateVideo);

  async function outputFixture(extension: string, original: string) {
    const dir = tempDirs.make("capability-output-");
    const outputBase = path.join(dir, "result");
    const outputPath = `${outputBase}${extension}`;
    await fs.writeFile(outputPath, original);
    await fs.chmod(outputPath, 0o640);
    return { dir, outputBase, outputPath };
  }

  async function expectOutputFile(
    fixture: Awaited<ReturnType<typeof outputFixture>>,
    contents: string,
  ) {
    expect(await fs.readFile(fixture.outputPath, "utf8")).toBe(contents);
    if (process.platform !== "win32") {
      expect((await fs.stat(fixture.outputPath)).mode & 0o777).toBe(0o640);
    }
    expect(await fs.readdir(fixture.dir)).toEqual([path.basename(fixture.outputPath)]);
  }

  function mockVideoFetch(
    body: ConstructorParameters<typeof Response>[0],
    init: ResponseInit = { headers: { "content-type": "video/mp4" } },
  ) {
    const fetchMock = vi.fn(async () => new Response(body, init));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function primeGeneratedVideoUrl(url: string): void {
    mocks.generateVideo.mockResolvedValue({
      provider: "vydra",
      model: "veo3",
      attempts: [],
      videos: [{ url, mimeType: "video/mp4", fileName: "provider-name.mp4" }],
    });
  }

  function primeImageFallback() {
    mocks.resolveCommandConfigWithSecrets.mockResolvedValueOnce({
      resolvedConfig: {},
      effectiveConfig: {
        agents: {
          defaults: {
            imageModel: {
              primary: "openrouter/google/gemma-4-31b-it:free",
              fallbacks: ["openrouter/google/gemma-4-31b-it"],
            },
          },
        },
      },
      diagnostics: [],
    });
  }

  function primeChatGptModel(provider: string, modelId: string) {
    mocks.acquireSimpleCompletionModelForAgent.mockResolvedValueOnce(
      preparedModel({ provider, modelId, chatGpt: true, release: mocks.releaseSimpleCompletion }),
    );
  }

  function primeGeneratedImage(
    model: string,
    fileName: string,
    buffer = Buffer.from("png-bytes"),
  ): void {
    mocks.generateImage.mockResolvedValue({
      provider: "openai",
      model,
      attempts: [],
      images: [{ buffer, mimeType: "image/png", fileName }],
    });
  }

  const firstTextToSpeechCall = () => callArg<Record<string, unknown>>(mocks.textToSpeech);
  const firstEmbeddingProviderCall = () =>
    callArg<Record<string, unknown>>(mocks.createEmbeddingProvider);

  function runtimeErrorMessages(): string[] {
    return mocks.runtime.error.mock.calls.map((call) => String(call[0] ?? ""));
  }

  function expectRuntimeErrorContains(expected: string): void {
    expect(runtimeErrorMessages().join("\n")).toContain(expected);
  }

  function cliOptions(options: Record<string, string | number | true | string[] | undefined>) {
    return Object.entries(options).flatMap(([name, value]) =>
      value === undefined
        ? []
        : value === true
          ? [`--${name}`]
          : (Array.isArray(value) ? value : [String(value)]).flatMap((entry) => [
              `--${name}`,
              entry,
            ]),
    );
  }

  it.each(["list", "inspect"])("queries capability metadata through %s", async (action) => {
    const nameOption = action === "inspect" ? ["--name", "image.edit"] : [];
    await runCap("capability", action, ...nameOption, "--json");
    if (action === "inspect") {
      expect(firstJsonOutput()).toMatchObject({ id: "image.edit", transports: ["local"] });
      const unknown = runCap("capability", "inspect", "--name", "no-such", "--json");
      await expect(unknown).rejects.toBeInstanceOf(ExpectedCliError);
      await expect(unknown).rejects.toThrow("Unknown capability: no-such");
    } else {
      const payload = (firstJsonOutput() as unknown as Array<{ id: string }> | undefined) ?? [];
      const ids = payload.map((entry) => entry.id);
      expect(ids).toContain("model.run");
      expect(ids).toContain("image.describe");
    }
  });

  it.each([
    ["inspect", "catalog-fixture/Work-Model"],
    ["missing", "cerebras/gpt-oss-120b"],
    ["run", "catalog-fixture/WORK-MODEL@work"],
  ] as const)("uses the requested agent's catalog for model %s", async (scenario, model) => {
    mocks.loadConfig.mockReturnValue({
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { main: {}, work: {} },
      },
    });
    const workModel = { provider: "catalog-fixture", id: "Work-Model", name: "Work model" };
    mocks.loadModelCatalog.mockImplementation(async (params) =>
      params?.agentId === "work" && scenario !== "missing" ? [workModel] : [],
    );
    const run = runCap(
      "infer",
      "model",
      "--agent",
      "work",
      scenario === "run" ? "run" : "inspect",
      ...cliOptions({ model, prompt: scenario === "run" ? "hello" : undefined, json: true }),
    );
    if (scenario === "missing") {
      await expect(run).rejects.toThrow("exit 1");
      expectRuntimeErrorContains("Model not found: cerebras/gpt-oss-120b");
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    } else {
      await run;
      if (scenario === "inspect") {
        expect(mocks.runtime.writeJson).toHaveBeenCalledWith(workModel);
      } else {
        expect(firstPreparedModelParams()).toMatchObject({
          agentId: "work",
          modelRef: "catalog-fixture/Work-Model@work",
          allowBundledStaticCatalogFallback: true,
          skipAgentDiscovery: true,
        });
      }
    }
    expect(mocks.loadModelCatalog).toHaveBeenCalledWith({
      config: mocks.loadConfig(),
      agentId: "work",
      readOnly: true,
    });
  });

  it("scopes provider state and model selection to an explicit agent", async () => {
    const cfg = {
      agents: {
        ownership: "explicit" as const,
        defaults: { systemAgent: { agentId: "beta" } },
        entries: {
          alpha: { model: "anthropic/claude-sonnet-4-6" },
          beta: { model: "openai/gpt-5.4" },
        },
      },
    };
    mocks.loadConfig.mockReturnValue(cfg);
    mocks.loadModelCatalog.mockResolvedValueOnce([
      { id: "claude-sonnet-4-6", provider: "anthropic", name: "Claude" },
      { id: "gpt-5.4", provider: "openai", name: "GPT" },
    ] as never);
    mocks.loadAuthProfileStoreForRuntime.mockImplementation(
      (agentDir) =>
        ({
          profiles:
            agentDir === "/tmp/agent-alpha"
              ? { "anthropic:alpha": { provider: "anthropic" } }
              : { "openai:beta": { provider: "openai" } },
          order: {},
        }) as never,
    );
    mocks.listProfilesForProvider.mockImplementation((store, provider) =>
      Object.entries(store.profiles as Record<string, { provider: string }>)
        .filter(([, profile]) => profile.provider === provider)
        .map(([id]) => id),
    );

    await runCapability("model", "providers", "--agent", "alpha", "--json");

    expect(mocks.loadModelCatalog).toHaveBeenCalledWith({
      config: cfg,
      agentId: "alpha",
      readOnly: true,
    });
    expect(mocks.resolveAgentDir.mock.calls.map((call) => call[1])).toEqual(["alpha", "alpha"]);
    expect(firstJsonOutput()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "anthropic", configured: true, selected: true }),
        expect.objectContaining({ provider: "openai", configured: false, selected: false }),
      ]),
    );
  });

  it("requires an explicit owner for agent-backed provider state in explicit fleets", async () => {
    mocks.loadConfig.mockReturnValue({
      agents: {
        ownership: "explicit",
        entries: { alpha: {}, beta: {} },
      },
    });

    await expect(runCapability("audio", "providers", "--json")).rejects.toMatchObject({
      name: "AgentSelectionRequiredError",
      message: expect.stringMatching(
        /inference provider inspection has no explicit owner[\s\S]*Pass --agent <id> or set agents\.defaults\.systemAgent\.agentId/,
      ),
    });
    expect(runtimeErrorMessages()).toEqual([]);
    expect(mocks.loadAuthProfileStoreForRuntime).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "prepares local model content and instructions (ChatGPT API: %s)",
    async (chatGpt) => {
      const tempInput = path.join(tempDirs.make("openclaw-model-run-image-"), "input.png");
      if (chatGpt) {
        primeChatGptModel("openai", "gpt-5.5");
      } else {
        await fs.writeFile(tempInput, Buffer.from(PNG_1X1_BASE64, "base64"));
      }
      await runModelProbe(
        "--prompt",
        chatGpt ? "hello" : "describe this",
        ...(chatGpt ? ["--model", "openai/gpt-5.5"] : ["--file", tempInput, "--thinking", "high"]),
      );
      const call = firstCompletionCall();
      expect(call?.context?.messages?.[0]?.role).toBe("user");
      if (chatGpt) {
        expect(call?.context?.systemPrompt).toBe(
          "You are a personal assistant running inside OpenClaw.",
        );
        expect(call?.context?.messages?.[0]?.content).toBe("hello");
      } else {
        expect(call?.options?.reasoning).toBe("high");
        expect(firstJsonOutput()?.transport).toBe("local");
        expect(mocks.callGateway).not.toHaveBeenCalled();
        expect(call?.context?.messages?.[0]?.content).toEqual([
          { type: "text", text: "describe this" },
          { type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" },
        ]);
        expect(call?.context).not.toHaveProperty("systemPrompt");
        expect(firstJsonOutput()?.inputs).toEqual([{ path: tempInput, mimeType: "image/png" }]);
      }
    },
  );

  it("normalizes HEIF sequence images before Gateway probes", async () => {
    const fileName = "opaque.bin";
    const source = Buffer.alloc(24);
    source.writeUInt32BE(source.length, 0);
    source.write("ftyp", 4, "ascii");
    source.write("msf1", 8, "ascii");
    const tempInput = path.join(tempDirs.make("openclaw-model-run-heif-sequence-"), fileName);
    await fs.writeFile(tempInput, source);

    await runModelProbe("--file", tempInput, "--gateway");

    expect(mocks.convertHeicToJpeg).toHaveBeenCalledWith(source);
    expect(firstGatewayCall()?.params?.attachments).toEqual([
      {
        type: "image",
        fileName,
        mimeType: "image/jpeg",
        content: Buffer.from("jpeg-normalized").toString("base64"),
      },
    ]);
    expect(firstJsonOutput()?.inputs).toEqual([{ path: tempInput, mimeType: "image/jpeg" }]);
  });

  it("rejects non-image files for model probes", async () => {
    const tempInput = path.join(os.tmpdir(), `openclaw-model-run-audio-${Date.now()}.mp3`);
    await fs.writeFile(tempInput, Buffer.from("not really audio"));

    await expect(runModelProbe("--file", tempInput)).rejects.toThrow("exit 1");

    expectRuntimeErrorContains("Only image files are supported");
    expect(mocks.completeWithPreparedSimpleCompletionModel).not.toHaveBeenCalled();
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("rejects local Codex provider probes before simple-completion dispatch", async () => {
    primeChatGptModel("codex", "gpt-5.4");

    await expect(runModelProbe("--model", "codex/gpt-5.4")).rejects.toThrow("exit 1");

    expectRuntimeErrorContains("Codex app-server agent runtime");
    expect(mocks.releaseSimpleCompletion).toHaveBeenCalledTimes(1);
    expect(mocks.completeWithPreparedSimpleCompletionModel).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  });

  it.each(invalidModelRunOptionCases)(
    "rejects invalid model run options $args before dispatch",
    async ({ args, error }) => {
      const run = runModelProbe(...args);
      await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
      await expect(run).rejects.toThrow(error);
      expect(mocks.acquireSimpleCompletionModelForAgent).not.toHaveBeenCalled();
      expect(mocks.completeWithPreparedSimpleCompletionModel).not.toHaveBeenCalled();
      expect(mocks.callGateway).not.toHaveBeenCalled();
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    },
  );

  it("runs gateway model probes in fresh raw sessions without chat-agent prompt policy or tools", async () => {
    const agentMeta = {
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbackAttempts: [
        {
          provider: "openrouter",
          model: "openrouter/auto",
          error: "model unavailable",
          reason: "model_not_found",
        },
      ],
    };
    mocks.callGateway.mockResolvedValueOnce({
      result: {
        payloads: [{ text: "gateway fallback reply" }],
        meta: { agentMeta },
      },
    } as never);
    await runModelProbe("--gateway");
    expect(firstJsonOutput()).toMatchObject({
      provider: "openai",
      model: "gpt-4.1-mini",
      attempts: [{ provider: "openrouter", model: "openrouter/auto", reason: "model_not_found" }],
    });
    await runCapability("model", "run", "--prompt", "again", "--gateway", "--json");
    const sessionIds = mocks.callGateway.mock.calls.map(([call]: [GatewayCall]) => {
      const sessionId = call.params?.sessionId;
      expect(sessionId).toEqual(expect.stringMatching(/^model-run-[0-9a-f-]{36}$/));
      expect(call).toMatchObject({
        method: "agent",
        params: {
          sessionKey: `agent:main:explicit:${String(sessionId)}`,
          cleanupBundleMcpOnRunEnd: true,
          modelRun: true,
          promptMode: "none",
        },
      });
      return sessionId;
    });
    expect(sessionIds).toHaveLength(2);
    expect(sessionIds[1]).not.toBe(sessionIds[0]);
  });

  it.each([false, true])(
    "authorizes Gateway model overrides and preserves profile refs (profile: %s)",
    async (profile) => {
      const model = profile ? "Anthropic/CLAUDE-OPUS-4-7@work" : "Anthropic/CLAUDE-HAIKU-4-5";
      const catalogId = profile ? "claude-opus-4-7" : "claude-haiku-4-5";
      const provider = profile ? "Anthropic" : "anthropic";
      const forwardedModel = profile ? "CLAUDE-OPUS-4-7@work" : "claude-haiku-4-5";
      const thinking = !profile;
      mocks.loadModelCatalog.mockResolvedValueOnce([
        { id: catalogId, provider: "anthropic", name: catalogId },
      ]);
      await runModelProbe(
        "--gateway",
        "--model",
        model,
        ...(thinking ? ["--thinking", "high"] : []),
      );
      if (thinking) {
        expect(firstGatewayCall()?.params?.thinking).toBe("high");
        expect(mocks.loadModelCatalog).toHaveBeenCalledWith(
          expect.objectContaining({ readOnly: true }),
        );
      }
      expect(firstGatewayCall()).toMatchObject({
        clientName: "gateway-client",
        method: "agent",
        mode: "backend",
        scopes: ["operator.admin"],
        params: { provider, model: forwardedModel, modelRun: true, promptMode: "none" },
      });
    },
  );

  const ttsGatewayKinds = ["tts status", "tts providers", "tts personas", "tts disable"];
  it.each(["local", "gateway", "audio", "tts", "image", "image-model", ...ttsGatewayKinds])(
    "cancels pending %s execution",
    async (kind) => {
      await interruptCapability((waitForAbort) => {
        if (kind === "gateway" || kind.startsWith("tts")) {
          mocks.callGateway.mockImplementationOnce(({ signal }) => waitForAbort(signal));
        } else if (kind === "local") {
          mocks.completeWithPreparedSimpleCompletionModel.mockImplementationOnce(({ options }) =>
            waitForAbort(options?.signal),
          );
        } else if (kind === "audio") {
          mocks.transcribeAudioFile.mockImplementationOnce((_params, execution) =>
            waitForAbort(execution?.signal),
          );
          return runCap("infer", "audio", "transcribe", "--file", "memo.m4a", "--json");
        } else if (kind === "image" || kind === "image-model") {
          const describeImage =
            kind === "image" ? mocks.describeImageFile : mocks.describePreparedImageWithModel;
          describeImage.mockImplementationOnce((_params, execution) =>
            waitForAbort(execution?.signal),
          );
          const model = kind === "image-model" ? ["--model", "ollama/vision"] : [];
          return runCapability("image", "describe", "--file", "photo.jpg", ...model, "--json");
        }
        if (kind.startsWith("tts")) {
          const command = kind === "tts" ? ["convert", "--text", "hello"] : [kind.slice(4)];
          return runCap("capability", "tts", ...command, "--gateway", "--json");
        }
        return runModelProbe(...(kind === "gateway" ? ["--gateway"] : []));
      });
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
      expect(mocks.runtime.log).not.toHaveBeenCalled();
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      expect(mocks.releaseSimpleCompletion).toHaveBeenCalledTimes(kind === "local" ? 1 : 0);
    },
  );

  it("routes audio-only MP4 to transcription", async () => {
    const { selectAttachments } = await import("../media-understanding/attachments.select.js");
    const ffmpeg = await import("../media/ffmpeg-exec.js");
    vi.spyOn(ffmpeg, "runFfprobe").mockResolvedValueOnce(
      JSON.stringify({ streams: [{ index: 0, codec_type: "audio" }] }),
    );
    const filePath = path.join(tempDirs.make("infer-audio-mp4-"), "recording.mp4");
    await fs.writeFile(filePath, "audio fixture");
    mocks.transcribeAudioFile.mockImplementationOnce(async ({ filePath: selectedPath, mime }) => ({
      text: selectAttachments({
        capability: "audio",
        attachments: [{ index: 0, path: selectedPath, mime }],
      }).selected.length
        ? "meeting notes"
        : undefined,
    }));
    await runCapability("audio", "transcribe", "--file", filePath, "--json");
    expect(firstJsonOutput()).toMatchObject({
      outputs: [{ text: "meeting notes", kind: "audio.transcription" }],
    });
  });

  it.each(["webm", "mp4"])(
    "cancels pending %s audio probe execution before transcription",
    async (extension) => {
      const scope = new AsyncWorkScope();
      const probe = await import("../media/media-probe.js");
      const { spawnCommand } = await import("../process/exec-spawn.js");
      let canceled = false;
      vi.spyOn(probe, "probeAudioContainerMime").mockImplementationOnce(async () => {
        const child = spawnCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
          reject: false,
          stdio: "ignore",
          timeout: 2_000,
        });
        scope.beginClose();
        canceled = (await child).isCanceled;
        return undefined;
      });
      await scope.track(() =>
        runCapability("audio", "transcribe", "--file", `memo.${extension}`, "--json"),
      );
      expect(canceled).toBe(true);
      expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    },
  );

  it("defaults tts status to gateway transport", async () => {
    await runCapability("tts", "status", "--json");

    expect(firstGatewayCall()?.method).toBe("tts.status");
    expect(firstJsonOutput()?.transport).toBe("gateway");
  });

  it("rejects conflicting TTS persona selectors before dispatch", async () => {
    const argv = ["infer", "tts", "set-persona", "--persona", "work", "--off", "--local", "--json"];
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    await registerCapabilityCli(program, ["node", "openclaw", ...argv]);
    await expect(program.parseAsync(argv, { from: "user" })).rejects.toMatchObject({
      code: "commander.conflictingOption",
      message: "error: option '--persona <id>' cannot be used with option '--off'",
    });
    expect(mocks.callGateway).not.toHaveBeenCalled();
    expect(mocks.updateTtsPrefsAsync).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  });

  it.each<[string, string[], string?, string?, number?]>([
    ["describe", ["https://cdn.example.com/clip%2Emp4?download=1#preview"]],
    ["describe", ["https://example.com/photo.png"], "ollama/qwen2.5vl:7b"],
    [
      "describe",
      ["https://example.com/photo.png"],
      "ollama/qwen2.5vl:7b",
      "Count visible buttons",
      120000,
    ],
    ["describe-many", ["a.jpg", "b.jpg"], undefined, "Extract all visible labels", 45000],
  ])(
    "describes images through %s with files %j and model %s",
    async (action, files, model, prompt, timeoutMs) => {
      await runCapability(
        "image",
        action,
        ...cliOptions({ file: files, model, prompt, "timeout-ms": timeoutMs, json: true }),
      );
      if (model) {
        expect(firstImagePrepareCall()).toMatchObject({ filePath: files[0], mediaUrl: files[0] });
        expect(firstImageDescribeWithModelCall()).toMatchObject({
          provider: "ollama",
          model: "qwen2.5vl:7b",
          prompt,
          timeoutMs,
        });
        expect(firstJsonOutput()).toMatchObject({ provider: "ollama", model: "gpt-4.1-mini" });
        expect(mocks.describeImageFile).not.toHaveBeenCalled();
      } else {
        expect(mocks.describeImageFile).toHaveBeenCalledTimes(files.length);
        for (const [index, file] of files.entries()) {
          const call = imageDescribeCall(index);
          if (action === "describe-many") {
            expect(path.basename(call?.filePath ?? "")).toBe(file);
            expect(call?.prompt).toBe(prompt);
            expect(call?.timeoutMs).toBe(timeoutMs);
          } else {
            expect(call).toMatchObject({ filePath: file, mediaUrl: file });
          }
        }
      }
      if (action === "describe") {
        const outputs = firstJsonOutput()?.outputs as Array<Record<string, unknown>>;
        expect(outputs[0]?.path).toBe(files[0]);
      }
    },
  );

  it.each(["default", "header", "bearer"])("uses the selected vision %s", async (auth) => {
    const separate = auth !== "default";
    const ref = { source: "env", provider: "default", id: "TEST_VISION_HEADER" } as const;
    const request =
      auth === "bearer"
        ? {
            headers: { authorization: "$UNUSED_VISION_HEADER" },
            auth: { mode: "authorization-bearer", token: "fixture-vision-header" },
          }
        : { headers: { Authorization: ref } };
    const image = {
      baseUrl: "https://default.example",
      request: {
        headers: {
          Authorization: separate ? { ...ref, id: "UNUSED_VISION_HEADER" } : "$TEST_VISION_HEADER",
        },
      },
    };
    const model = {
      provider: "ollama",
      model: "vision",
      capabilities: ["image"],
      ...(separate && { baseUrl: "https://selected.example", request }),
    };
    const read = resolveConfigForRead({ tools: { media: { image, models: [model] } } }, {});
    const config = coerceConfig(read.resolvedConfigRaw);
    setConfigResolutionFacts(config, read.resolutionFacts);
    mocks.loadConfig.mockReturnValue(config);
    const { resolveCommandConfigWithSecrets } = await vi.importActual<
      typeof import("./command-config-resolution.js")
    >("./command-config-resolution.js");
    const resolver = await import("./command-config-resolution.js");
    vi.mocked(resolver.resolveCommandConfigWithSecrets).mockImplementation((params) =>
      resolveCommandConfigWithSecrets({ ...params, localGatewayAbsent: true }),
    );
    const { redactCaptureText } = await import("../proxy-capture/header-redaction.js");
    const { captureSecretRedactionRegistrySnapshot, installSecretRedactionRegistrySnapshot } =
      await import("../logging/secret-redaction-registry.js");
    const previous = captureSecretRedactionRegistrySnapshot();
    vi.stubEnv("TEST_VISION_HEADER", "Bearer fixture-vision-header");
    vi.stubEnv("UNUSED_VISION_HEADER", undefined);
    try {
      await runCapability(
        "image",
        "describe",
        "--file",
        "photo.jpg",
        "--model",
        "ollama/vision",
        "--json",
      );
      const call = firstImageDescribeWithModelCall();
      const media = call?.cfg.tools?.media;
      const { resolveImageRequestEndpoint } = await import("../media-understanding/resolve.js");
      expect(
        await resolveImageRequestEndpoint(
          media?.image,
          media?.models?.[0],
          call?.resolveModelRequest,
        ),
      ).toEqual({
        baseUrl: model.baseUrl ?? image.baseUrl,
        headers: { Authorization: "Bearer fixture-vision-header" },
      });
      if (auth !== "bearer") {
        expect(redactCaptureText("echo: fixture-vision-header")).toBe("echo: [REDACTED]");
      }
    } finally {
      installSecretRedactionRegistrySnapshot(previous);
      vi.unstubAllEnvs();
    }
  });

  it("prepares input once before retrying explicit image models", async () => {
    primeImageFallback();
    mocks.describePreparedImageWithModel
      .mockRejectedValueOnce(new Error("upstream 429 rate limit"))
      .mockResolvedValueOnce({ text: "fallback description", model: "google/gemma-4-31b-it" });
    await runCapability(
      "image",
      "describe",
      ...cliOptions({
        file: "photo.jpg",
        model: "openrouter/google/gemma-4-31b-it:free",
        json: true,
      }),
    );
    expect(mocks.prepareImageDescriptionInput).toHaveBeenCalledTimes(1);
    expect(firstImagePrepareCall()).toMatchObject({
      modelCandidates: [
        { provider: "openrouter", model: "google/gemma-4-31b-it:free" },
        { provider: "openrouter", model: "google/gemma-4-31b-it" },
      ],
    });
    const calls = mocks.describePreparedImageWithModel.mock.calls;
    expect(calls.map(([call]) => `${call.provider}/${call.model}`)).toEqual([
      "openrouter/google/gemma-4-31b-it:free",
      "openrouter/google/gemma-4-31b-it",
    ]);
    expect(firstJsonOutput()).toMatchObject({
      ok: true,
      capability: "image.describe",
      provider: "openrouter",
      model: "google/gemma-4-31b-it",
      attempts: [
        {
          provider: "openrouter",
          model: "google/gemma-4-31b-it:free",
          error: "upstream 429 rate limit",
        },
      ],
      outputs: [{ text: "fallback description", model: "google/gemma-4-31b-it" }],
    });
  });

  it("does not start an image fallback after interruption", async () => {
    primeImageFallback();
    const scope = new AsyncWorkScope();
    mocks.describePreparedImageWithModel.mockImplementationOnce(async () => {
      scope.beginClose(new DOMException("interrupted", "AbortError"));
      throw new Error("upstream 429 rate limit");
    });
    await scope.track(() =>
      runCapability(
        "image",
        "describe",
        ...cliOptions({
          file: "photo.jpg",
          model: "openrouter/google/gemma-4-31b-it:free",
          json: true,
        }),
      ),
    );
    await scope.drain();
    expect(mocks.describePreparedImageWithModel).toHaveBeenCalledTimes(1);
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    expect(mocks.runtime.error).not.toHaveBeenCalled();
  });

  it.each([
    ["image", "describe", "photo.jpg", false, "description", undefined],
    ["image", "describe", "photo.jpg", true, "image", "agents.defaults.imageModel.primary"],
    ["audio", "transcribe", "memo.m4a", false, "transcript", undefined],
    ["audio", "transcribe", "memo.m4a", true, "audio transcription", "tools.media.models"],
  ] as const)(
    "reports empty %s results (action %s, file %s, missing provider %s)",
    async (domain, action, file, missing, label, hint) => {
      const error = missing
        ? `No ${label}${domain === "image" ? " understanding" : ""} provider is configured or ready`
        : `No ${label} returned for ${domain}: ${path.resolve(file)}`;
      const runtime = domain === "image" ? mocks.describeImageFile : mocks.transcribeAudioFile;
      runtime.mockResolvedValueOnce({
        text: undefined,
        ...(missing
          ? {
              decision: {
                capability: domain,
                outcome: "skipped",
                attachments: [{ attachmentIndex: 0, attempts: [] }],
              },
            }
          : {}),
      } as never);
      await expect(runCapability(domain, action, "--file", file, "--json")).rejects.toThrow(
        "exit 1",
      );
      if (missing) {
        expectRuntimeErrorContains(error);
        expectRuntimeErrorContains(hint!);
      } else {
        expect(runtimeErrorMessages()).toEqual([error]);
      }
    },
  );

  it("rewrites mismatched explicit image output extensions to the detected file type", async () => {
    const jpegBase64 =
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxAQEBUQEBAVFRUVFRUVFRUVFRUVFRUVFRUXFhUVFRUYHSggGBolHRUVITEhJSkrLi4uFx8zODMsNygtLisBCgoKDg0OGhAQGi0fHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAEAAQMBIgACEQEDEQH/xAAXAAEBAQEAAAAAAAAAAAAAAAAAAQID/8QAFhEBAQEAAAAAAAAAAAAAAAAAAAER/9oADAMBAAIQAxAAAAH2AP/EABgQAQEAAwAAAAAAAAAAAAAAAAEAEQIS/9oACAEBAAEFAk1o7//EABYRAQEBAAAAAAAAAAAAAAAAAAABEf/aAAgBAwEBPwGn/8QAFhEBAQEAAAAAAAAAAAAAAAAAABEB/9oACAECAQE/AYf/xAAaEAACAgMAAAAAAAAAAAAAAAABEQAhMUFh/9oACAEBAAY/AjK9cY2f/8QAGhABAQACAwAAAAAAAAAAAAAAAAERITFBUf/aAAgBAQABPyGQk7W5jVYkA//Z";
    primeGeneratedImage("gpt-image-1", "provider-output.png", Buffer.from(jpegBase64, "base64"));

    const tempOutput = path.join(os.tmpdir(), `openclaw-image-mismatch-${Date.now()}.png`);
    await fs.rm(tempOutput, { force: true });
    await fs.rm(tempOutput.replace(/\.png$/, ".jpg"), { force: true });

    await generateImage("--output", tempOutput);

    const outputs = firstJsonOutput()?.outputs as Array<Record<string, unknown>>;
    expect(outputs).toHaveLength(1);
    expect(outputs[0]?.path).toBe(tempOutput.replace(/\.png$/, ".jpg"));
    expect(outputs[0]?.mimeType).toBe("image/jpeg");
  });

  it("forwards image generation options using the leaf agent", async () => {
    mocks.loadConfig.mockReturnValue({
      agents: { entries: { alpha: {}, beta: {} }, ownership: "explicit" },
    });
    primeGeneratedImage("gpt-image-1", "provider-output.png");

    await runCapabilityWithParentAgent(
      "image",
      "generate",
      "alpha",
      ...cliOptions({
        agent: "beta",
        prompt: "portrait",
        quality: "max",
        resolution: " 2k ",
        "openai-moderation": "low",
        json: true,
      }),
    );

    expect(firstImageGenerationCall()).toMatchObject({
      agentDir: "/tmp/agent-beta",
      quality: "max",
      resolution: "2K",
      providerOptions: { openai: { moderation: "low" } },
    });
  });

  it.each(["generate", "edit"])(
    "rejects invalid image %s resolution before dispatch",
    async (action) => {
      await expect(
        runCapability(
          "image",
          action,
          "--prompt",
          "portrait",
          ...(action === "edit" ? ["--file", "unused.png"] : []),
          "--resolution",
          "1080p",
          "--json",
        ),
      ).rejects.toThrow("exit 1");
      expectRuntimeErrorContains("resolution must be one of 1K, 2K, or 4K");
      expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
      expect(mocks.generateImage).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "capability",
      ["image", "generate", "--prompt", "friendly lobster", "--json", "--timeout-ms"],
      "",
      "Invalid --timeout-ms. Use a positive millisecond value, e.g. --timeout-ms 30000.",
    ],
    [
      "capability",
      ["image", "generate", "--prompt", "friendly lobster", "--json", "--timeout-ms"],
      "1000ms",
      'Invalid --timeout-ms. Use a positive millisecond value, e.g. --timeout-ms 30000. Received: "1000ms".',
    ],
    [
      "infer",
      ["web", "search", "--query", "ping", "--limit"],
      "",
      "--limit must be a positive integer",
    ],
  ] as const)(
    "rejects invalid numeric input before %s %j dispatch",
    async (command, argv, raw, message) => {
      const webSearchRuntime = await import("../web-search/runtime.js");
      vi.mocked(webSearchRuntime.runWebSearch).mockClear();
      const run = runCap(command, ...argv, raw);
      await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
      await expect(run).rejects.toMatchObject({
        message,
        humanOutput: message,
        machineOutput: message,
      });
      expect(mocks.runtime.error).not.toHaveBeenCalled();
      expect(mocks.runtime.exit).not.toHaveBeenCalled();
      expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
      expect(webSearchRuntime.runWebSearch).not.toHaveBeenCalled();
      expect(mocks.generateVideo).not.toHaveBeenCalled();
      expect(mocks.describeImageFile).not.toHaveBeenCalled();
      expect(mocks.prepareImageDescriptionInput).not.toHaveBeenCalled();
      expect(mocks.describePreparedImageWithModel).not.toHaveBeenCalled();
      expect(mocks.generateImage).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "downloads generated videos with private-network opt-in %s",
    async (allowPrivateNetwork) => {
      if (allowPrivateNetwork) {
        mocks.loadConfig.mockReturnValue({
          models: { providers: { vydra: { request: { allowPrivateNetwork: true } } } },
        });
      }
      const url = allowPrivateNetwork
        ? "http://127.0.0.2:40123/private-video.mp4"
        : "https://example.com/generated-video.mp4";
      primeGeneratedVideoUrl(url);
      const fetchMock = mockVideoFetch(Buffer.from("video-bytes"));
      const fixture = allowPrivateNetwork
        ? undefined
        : await outputFixture(".mp4", "previous-video");
      await generateVideo(...(fixture ? ["--output", fixture.outputBase] : []));
      expect(firstVideoGenerationCall()?.durationSeconds).toBeUndefined();
      const fetchCalls = fetchMock.mock.calls as unknown as Array<[string, { signal?: unknown }]>;
      expect(fetchCalls[0]?.[0]).toBe(url);
      const output = firstJsonOutput();
      const outputs = output?.outputs as Array<Record<string, unknown>>;
      expect(output?.capability).toBe("video.generate");
      expect(output?.provider).toBe("vydra");
      expect(outputs).toHaveLength(1);
      if (fixture) {
        expect(fetchCalls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
        await expectOutputFile(fixture, "video-bytes");
        expect(outputs[0]?.path).toBe(fixture.outputPath);
        expect(outputs[0]?.mimeType).toBe("video/mp4");
        expect(outputs[0]?.size).toBe(11);
      }
    },
  );

  registerVideoOutputCapabilityCliTests({
    mocks,
    generateVideo,
    primeGeneratedVideoUrl,
    mockVideoFetch,
    outputFixture,
    expectOutputFile,
    expectRuntimeErrorContains,
  });

  it("preserves buffered image output when publication fails", async () => {
    const buffer = Buffer.alloc(2_048, 0x49);
    primeGeneratedImage("gpt-image-2", "generated.png", buffer);
    const fixture = await outputFixture(".png", "existing-image");
    const { outputBase } = fixture;

    const writeFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      const [filePath, data, options] = args;
      if (typeof filePath === "string" && Buffer.isBuffer(data) && data.equals(buffer)) {
        await writeFile(filePath, data.subarray(0, 17), options);
        throw new Error("injected buffered media write failure");
      }
      await writeFile(...args);
    });

    await expect(generateImage("--output", outputBase)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("injected buffered media write failure");
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    await expectOutputFile(fixture, "existing-image");
  });

  it("blocks private-network url-only generated video downloads by default", async () => {
    mocks.loadConfig.mockReturnValue({});
    primeGeneratedVideoUrl("http://127.0.0.2:40123/private-video.mp4?sig=secret-presigned-token");
    const fetchMock = mockVideoFetch(Buffer.from("video-bytes"));

    await expect(generateVideo()).rejects.toThrow("exit 1");

    expect(fetchMock).not.toHaveBeenCalled();
    expectRuntimeErrorContains("Blocked hostname or private/internal/special-use IP address");
    expect(runtimeErrorMessages().join("\n")).not.toContain("secret-presigned-token");
    expect(runtimeErrorMessages().join("\n")).not.toContain("/private-video.mp4");
  });

  it.each([
    ["2.5", 2.5],
    ["0.5", 0.5],
    ["2e0", 2],
  ] as const)(
    "passes video duration %s and generation parameters through to runtime",
    async (duration, expected) => {
      mocks.generateVideo.mockResolvedValue({
        provider: "minimax",
        model: "MiniMax-Hailuo-2.3",
        attempts: [],
        ignoredOverrides: [
          { key: "audio", value: true },
          { key: "watermark", value: true },
        ],
        videos: [
          {
            buffer: Buffer.from("video-bytes"),
            mimeType: "video/mp4",
            fileName: "provider-name.mp4",
          },
        ],
      });

      await generateVideo(
        ...cliOptions({
          model: "minimax/MiniMax-Hailuo-2.3",
          size: "1280x768",
          "aspect-ratio": "16:9",
          resolution: "768p",
          duration,
          audio: true,
          watermark: true,
          "timeout-ms": 300000,
        }),
      );

      const videoCall = firstVideoGenerationCall();
      expect(videoCall?.prompt).toBe("friendly lobster");
      expect(videoCall?.modelOverride).toBe("minimax/MiniMax-Hailuo-2.3");
      expect(videoCall?.size).toBe("1280x768");
      expect(videoCall?.aspectRatio).toBe("16:9");
      expect(videoCall?.resolution).toBe("768P");
      expect(videoCall?.durationSeconds).toBe(expected);
      expect(videoCall?.audio).toBe(true);
      expect(videoCall?.watermark).toBe(true);
      expect(videoCall?.timeoutMs).toBe(300000);
      expect(firstJsonOutput()?.ignoredOverrides).toEqual([
        { key: "audio", value: true },
        { key: "watermark", value: true },
      ]);
    },
  );

  it("reports video duration and resolution normalization", async () => {
    const normalization = {
      durationSeconds: {
        requested: 12,
        applied: 10,
        supportedValues: [2, 3, 4, 5, 6, 7, 8, 9, 10],
      },
      resolution: { requested: "1080P", applied: "720p" },
    };
    mocks.generateVideo.mockResolvedValue({
      provider: "fal",
      model: "fal-ai/wan/v2.2-a14b/text-to-video",
      attempts: [],
      normalization,
      videos: [{ buffer: Buffer.from("video-bytes"), mimeType: "video/mp4" }],
    });

    await generateVideo(
      ...cliOptions({
        model: "fal/fal-ai/wan/v2.2-a14b/text-to-video",
        duration: 12,
        resolution: "1080P",
      }),
    );

    expect(firstJsonOutput()?.normalization).toEqual(normalization);
  });

  it.each([
    ["google/gemini-omni-1.2-flash", "4k", "4K"],
    ["fal/fal-ai/wan/v2.2-a14b/text-to-video", "580p", "580P"],
    ["fal/fal-ai/custom/text-to-video", "Portrait-HD", "Portrait-HD"],
  ])("passes %s resolution %s through to the runtime", async (model, resolution, expected) => {
    mocks.generateVideo.mockResolvedValue({
      provider: "google",
      model: "gemini-omni-1.2-flash",
      attempts: [],
      ignoredOverrides: [],
      videos: [{ buffer: Buffer.from("video-bytes"), mimeType: "video/mp4" }],
    });

    await generateVideo(...cliOptions({ model, resolution }));

    expect(firstVideoGenerationCall()?.resolution).toBe(expected);
  });

  it("fails video generate when a provider returns an undeliverable asset", async () => {
    mocks.generateVideo.mockResolvedValue({
      provider: "vydra",
      model: "veo3",
      attempts: [],
      videos: [{ mimeType: "video/mp4" }],
    });

    await expect(generateVideo()).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Video asset at index 0 has neither buffer nor url");
  });

  it("fails closed when an url-only generated video exceeds the in-memory byte cap", async () => {
    mocks.loadConfig.mockReturnValue({});
    primeGeneratedVideoUrl("https://example.com/oversized-video.mp4?sig=secret-presigned-token");
    const oneMiBChunk = new Uint8Array(1024 * 1024);
    const overCapChunks = 64;
    let enqueued = 0;
    let canceled = false;
    const oversizedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (enqueued >= overCapChunks) {
          controller.close();
          return;
        }
        enqueued += 1;
        controller.enqueue(oneMiBChunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const fetchMock = mockVideoFetch(oversizedBody);

    await expect(generateVideo()).rejects.toThrow("exit 1");

    const fetchCalls = fetchMock.mock.calls as unknown as Array<[string]>;
    expect(fetchCalls[0]?.[0]).toBe(
      "https://example.com/oversized-video.mp4?sig=secret-presigned-token",
    );
    expectRuntimeErrorContains("vydra generated video download exceeds 16777216 bytes");
    expect(runtimeErrorMessages().join("\n")).not.toContain("secret-presigned-token");
    expect(runtimeErrorMessages().join("\n")).not.toContain("https://example.com");
    expect(canceled).toBe(true);
    expect(enqueued).toBeLessThan(overCapChunks);
    expect(enqueued).toBeLessThanOrEqual(18);
  });

  it.each([
    {
      status: 403,
      statusText: "Forbidden",
      body: "download forbidden",
      error: "vydra generated video download failed",
    },
    {
      status: 200,
      statusText: "OK",
      body: "render still processing",
      error: "vydra generated video download: malformed video response",
    },
  ])(
    "rejects textual generated-video downloads with HTTP $status",
    async ({ status, statusText, body, error }) => {
      mocks.loadConfig.mockReturnValue({});
      primeGeneratedVideoUrl("https://example.com/private-video.mp4?sig=secret-presigned-token");
      mockVideoFetch(body, { status, statusText, headers: { "content-type": "text/plain" } });
      await expect(generateVideo()).rejects.toThrow("exit 1");
      expectRuntimeErrorContains(error);
      if (status === 403) {
        expectRuntimeErrorContains("HTTP 403");
      }
      expect(runtimeErrorMessages().join("\n")).not.toContain("secret-presigned-token");
      expect(runtimeErrorMessages().join("\n")).not.toContain("https://example.com");
      expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: "buffered", withOutput: false },
    { mode: "streamed", withOutput: true },
  ])("rejects an empty-body url-only generated video in $mode mode", async ({ withOutput }) => {
    mocks.loadConfig.mockReturnValue({});
    primeGeneratedVideoUrl("https://example.com/empty-video.mp4");
    mockVideoFetch(Buffer.alloc(0));
    const fixture = withOutput ? await outputFixture(".mp4", "keep-existing-video") : undefined;
    await expect(
      generateVideo(...(fixture ? ["--output", fixture.outputBase] : [])),
    ).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Generated media output is empty");
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    if (fixture) {
      await expectOutputFile(fixture, "keep-existing-video");
    }
  });

  it.each(["   ", "0", "-5", "0.4", "abc", "Infinity", "1e309", "9007199254740992"])(
    "rejects invalid video duration %s before dispatch",
    async (duration) => {
      const webSearchRuntime = await import("../web-search/runtime.js");
      vi.mocked(webSearchRuntime.runWebSearch).mockClear();
      await expect(generateVideo("--duration", duration)).rejects.toThrow("exit 1");

      expectRuntimeErrorContains(
        "--duration must be a positive duration (1–9007199254740991s after rounding; e.g. 1, 2.5, 10).",
      );
      expect(mocks.resolveCommandConfigWithSecrets).not.toHaveBeenCalled();
      expect(webSearchRuntime.runWebSearch).not.toHaveBeenCalled();
      expect(mocks.generateImage).not.toHaveBeenCalled();
      expect(mocks.generateVideo).not.toHaveBeenCalled();
    },
  );

  registerMediaPathCapabilityCliTests({ mocks, tempDirs, firstJsonOutput });

  it.each([
    {
      name: "default provider without a config block",
      config: {},
      args: [],
      expected: { tts: { providers: { openai: { apiKey: "profile-openai-key" } } } },
    },
    {
      name: "root provider",
      config: { tts: { providers: { openai: { voice: "coral" } } } },
      args: ["--provider", " OpenAI ", "--model", " openai/gpt-4o-mini-tts ", "--voice", "alloy"],
      expectedOverrides: {
        provider: "openai",
        providerOverrides: { openai: { modelId: "gpt-4o-mini-tts", voiceId: "alloy" } },
      },
      expected: {
        tts: { providers: { openai: { voice: "coral", apiKey: "profile-openai-key" } } },
      },
    },
    {
      name: "channel provider",
      config: {
        channels: { discord: { tts: { providers: { openai: { speakerVoice: "nova" } } } } },
      },
      args: ["--channel", "discord"],
      expected: {
        channels: {
          discord: {
            tts: { providers: { openai: { speakerVoice: "nova", apiKey: "profile-openai-key" } } },
          },
        },
      },
    },
  ])(
    "hydrates $name TTS config from API-key profiles",
    async ({ config, args, expected, expectedOverrides }) => {
      mocks.loadConfig.mockReturnValue(config);
      primeOpenAiAuthProfile();
      if (expectedOverrides) {
        mocks.resolveExplicitTtsOverridesAsync.mockResolvedValueOnce(expectedOverrides);
      }
      await convertTts(...args);
      expect(mocks.resolveApiKeyForProviderCore).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "openai",
          cfg: config,
        }),
      );
      expect(firstTextToSpeechCall()?.cfg).toEqual(expected);
      if (expectedOverrides) {
        expect(mocks.resolveExplicitTtsOverridesAsync).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: "openai",
            ...expectedOverrides.providerOverrides.openai,
          }),
        );
        expect(firstTextToSpeechCall()).toMatchObject({
          overrides: expectedOverrides,
          disableFallback: true,
        });
      }
      expect(mocks.updateTtsPrefsAsync).not.toHaveBeenCalled();
      expect(mocks.setRuntimeConfigSnapshot).toHaveBeenLastCalledWith(expected, undefined);
    },
  );

  it.each([
    {
      name: "inherited channel",
      config: {
        tts: { providers: { openai: { apiKey: "config-key" } } },
        channels: { discord: { tts: { providers: { openai: { speakerVoice: "nova" } } } } },
      },
      args: ["--channel", "discord"],
      resolved: { providerConfigs: { openai: { apiKey: "config-key", speakerVoice: "nova" } } },
    },
    {
      name: "provider map",
      config: { tts: { providers: { openai: { apiKey: "config-key" } } } },
      args: ["--model", "openai/gpt-4o-mini-tts"],
      resolved: { providerConfigs: {} },
    },
    {
      name: "token profile",
      config: { tts: { provider: "openai" } },
      args: [],
      resolved: { providerConfigs: {} },
      token: true,
    },
  ])("preserves existing $name TTS credentials", async ({ config, args, resolved, token }) => {
    mocks.loadConfig.mockReturnValue(config);
    mocks.resolveTtsConfig.mockReturnValue(resolved);
    primeOpenAiAuthProfile(token ? "token" : "api-key");
    await convertTts(...args);
    if (token) {
      const cfg = firstTextToSpeechCall()?.cfg as {
        tts?: { providers?: { openai?: { apiKey?: string } } };
      };
      expect(cfg.tts?.providers?.openai?.apiKey).toBeUndefined();
    } else {
      expect(firstTextToSpeechCall()?.cfg).toEqual(config);
      expect(mocks.resolveApiKeyForProviderCore).not.toHaveBeenCalled();
    }
  });

  it("preserves explicit TTS selection without inventing overrides", async () => {
    mocks.resolveExplicitTtsOverridesAsync.mockResolvedValueOnce({ provider: "xiaomi" });
    await convertTts("--provider", "xiaomi");
    expect(mocks.resolveExplicitTtsOverridesAsync).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "xiaomi", modelId: undefined }),
    );
    expect(firstTextToSpeechCall()?.disableFallback).toBe(true);
  });

  it("rejects conflicting TTS provider and model selections", async () => {
    const run = convertTts("--provider", "xiaomi", "--model", "openai/gpt-4o-mini-tts");
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toThrow("TTS --provider must match the provider in --model.");
  });

  it("fails clearly when gateway TTS output is requested against a remote gateway", async () => {
    mocks.loadConfig.mockReturnValue({
      gateway: { mode: "remote", remote: { url: "wss://gateway.example.com" } },
    });

    await expect(convertTts("--gateway", "--output", "hello.mp3")).rejects.toThrow("exit 1");

    expectRuntimeErrorContains("--output is not supported for remote gateway TTS yet");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it.each(["normal", "copy-failure", "interrupted-existing", "interrupted-absent"])(
    "keeps TTS publication and source custody for %s",
    async (mode) => {
      const fixture = await outputFixture(".wav", "existing-speech");
      const sourcePath = path.join(tempDirs.make("tts-source-"), "source.wav");
      const wav = Buffer.alloc(64);
      wav.write("RIFF", 0, "ascii");
      wav.writeUInt32LE(56, 4);
      wav.write("WAVEfmt ", 8, "ascii");
      await fs.writeFile(sourcePath, wav);
      if (mode === "interrupted-absent") {
        await fs.rm(fixture.outputPath);
      }
      mocks.callGateway.mockResolvedValueOnce({
        audioPath: sourcePath,
        provider: "google",
        outputFormat: "wav",
        voiceCompatible: false,
      });
      const scope = new AsyncWorkScope();
      const readFile = fs.readFile.bind(fs);
      vi.spyOn(fs, "readFile").mockImplementationOnce(async () => {
        const buffer = await readFile(sourcePath);
        if (mode.startsWith("interrupted")) {
          scope.beginClose(new Error("command interrupted"));
        }
        return buffer;
      });
      const writeFile = fs.writeFile.bind(fs);
      vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
        const [destination, data] = args;
        if (
          mode === "copy-failure" &&
          typeof destination === "string" &&
          destination.startsWith(fixture.dir) &&
          Buffer.isBuffer(data)
        ) {
          await writeFile(destination, data.subarray(0, 17));
          throw new Error("injected TTS copy failure");
        }
        await writeFile(...args);
      });
      const requested = fixture.outputBase;
      const running = scope.track(() =>
        convertTts("--gateway", "--voice", "alloy", "--output", requested),
      );
      if (mode === "copy-failure") {
        await expect(running).rejects.toThrow("exit 1");
        expectRuntimeErrorContains("injected TTS copy failure");
      } else {
        await running;
      }
      expect(firstGatewayCall()?.method).toBe("tts.convert");
      expect(firstGatewayCall()?.params?.provider).toBeUndefined();
      expect(firstGatewayCall()?.params?.voiceId).toBe("alloy");
      if (mode === "normal") {
        expect(firstJsonOutput()).toMatchObject({
          outputs: [{ path: fixture.outputPath, mimeType: "audio/wav", size: 64, format: "wav" }],
        });
        expect(await fs.readFile(fixture.outputPath)).toEqual(wav);
      } else {
        expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
        if (mode === "interrupted-absent") {
          expect(await fs.readdir(fixture.dir)).toEqual([]);
        } else {
          await expectOutputFile(fixture, "existing-speech");
        }
      }
      await expect(fs.access(requested)).rejects.toThrow();
      expect(await fs.readFile(sourcePath)).toEqual(wav);
      await scope.drain();
    },
  );

  it("refuses to overwrite existing files when TTS output rewrites an explicit extension", async () => {
    const fixture = await outputFixture(".wav", "existing-speech");
    const sourcePath = path.join(tempDirs.make("tts-source-"), "source.wav");
    const wav = Buffer.alloc(64);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(56, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    await fs.writeFile(sourcePath, wav);

    const primeGatewayTts = () =>
      mocks.callGateway.mockResolvedValueOnce({
        audioPath: sourcePath,
        provider: "google",
        outputFormat: "wav",
        voiceCompatible: false,
      });

    primeGatewayTts();
    const requestedMp3 = `${fixture.outputBase}.mp3`;
    await expect(convertTts("--gateway", "--output", requestedMp3)).rejects.toThrow("exit 1");
    expectRuntimeErrorContains("Refusing to overwrite existing file at derived output path");
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
    await expectOutputFile(fixture, "existing-speech");

    vi.clearAllMocks();
    primeGatewayTts();
    const freshMp3 = path.join(fixture.dir, "fresh.mp3");
    const freshWav = path.join(fixture.dir, "fresh.wav");
    await convertTts("--gateway", "--output", freshMp3);
    expect(await fs.readFile(freshWav)).toEqual(wav);

    vi.clearAllMocks();
    primeGatewayTts();
    await convertTts("--gateway", "--output", fixture.outputPath);
    expect(await fs.readFile(fixture.outputPath)).toEqual(wav);
  });

  it("lists available embedding providers without selecting one for keyword-only memory", async () => {
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValueOnce({
      provider: "none",
    });
    await runCapability("embedding", "providers", "--json");
    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "openai", available: true, selected: false }),
    ]);
  });

  it("uses the selected agent's configured embedding width only with its memory provider", async () => {
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValueOnce({
      provider: "gemini",
      model: "gemini-embedding-2",
      outputDimensionality: 768,
    });
    await runCapability("embedding", "create", "--text", "hello", "--json");
    expect(firstEmbeddingProviderCall()).toMatchObject({
      provider: "gemini",
      model: "gemini-embedding-2",
      outputDimensionality: 768,
    });
    mocks.createEmbeddingProvider.mockClear();
    await runCapability(
      "embedding",
      "create",
      "--model",
      "openai/text-embedding-3-small",
      "--text",
      "hello",
      "--json",
    );
    expect(firstEmbeddingProviderCall()).toMatchObject({
      provider: "openai",
      model: "text-embedding-3-small",
    });
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("outputDimensionality");
    expect(mocks.resolveMemorySearchConfig).toHaveBeenCalledTimes(1);
  });

  it("uses the selected agent's memory embedding model when a custom provider has no default", async () => {
    mocks.resolveAgentConfig.mockReturnValue({ memory: { search: { provider: "embedding" } } });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "embedding"
        ? {
            id: "openai-compatible",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValueOnce({
      provider: "embedding",
      model: "bge-m3",
      outputDimensionality: 1024,
    });
    await runCapability(
      "embedding",
      "create",
      "--provider",
      "embedding",
      "--text",
      "hello",
      "--json",
    );
    expect(firstEmbeddingProviderCall()).toMatchObject({
      provider: "embedding",
      model: "bge-m3",
      outputDimensionality: 1024,
    });
    expect(mocks.resolveMemorySearchConfig).toHaveBeenCalledTimes(1);
  });

  it("keeps OpenAI's standalone default for --provider auto when memory selects OpenAI with another model", async () => {
    mocks.resolveAgentConfig.mockReturnValue({ memory: { search: { provider: "openai" } } });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "openai"
        ? {
            id: "openai",
            defaultModel: "text-embedding-3-small",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValue({
      provider: "openai",
      model: "text-embedding-3-large",
      remote: { baseUrl: "http://memory.invalid/v1" },
      outputDimensionality: 3072,
    });
    await runCapability("embedding", "create", "--provider", "auto", "--text", "hello", "--json");
    expect(firstEmbeddingProviderCall()).toMatchObject({ provider: "auto", model: "" });
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("outputDimensionality");
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("remote");
    expect(mocks.resolveMemorySearchConfig).not.toHaveBeenCalled();
  });

  it("keeps Copilot's runtime embedding default even when memory selects Copilot with another model", async () => {
    mocks.resolveAgentConfig.mockReturnValue({
      memory: { search: { provider: "github-copilot" } },
    });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "github-copilot"
        ? {
            id: "github-copilot",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValue({
      provider: "github-copilot",
      model: "text-embedding-3-large",
      remote: { baseUrl: "http://memory.invalid/v1" },
      outputDimensionality: 3072,
    });
    await runCapability(
      "embedding",
      "create",
      "--provider",
      "github-copilot",
      "--text",
      "hello",
      "--json",
    );
    expect(firstEmbeddingProviderCall()).toMatchObject({ provider: "github-copilot", model: "" });
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("outputDimensionality");
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("remote");
    expect(mocks.resolveMemorySearchConfig).not.toHaveBeenCalled();
  });

  it("does not reuse a separately configured Gemini memory route for --provider google", async () => {
    mocks.resolveAgentConfig.mockReturnValue({ memory: { search: { provider: "gemini" } } });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "google" || id === "gemini"
        ? {
            id: "openai-compatible",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValue({
      provider: "gemini",
      model: "gemini-embedding-2",
      remote: { baseUrl: "http://gemini-memory.invalid/v1" },
      outputDimensionality: 768,
    });
    await runCapability("embedding", "create", "--provider", "google", "--text", "hello", "--json");
    expect(firstEmbeddingProviderCall()).toMatchObject({ provider: "google", model: "" });
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("outputDimensionality");
    expect(firstEmbeddingProviderCall()).not.toHaveProperty("remote");
    expect(mocks.resolveMemorySearchConfig).not.toHaveBeenCalled();
  });

  it("reuses the matching custom memory route when a generic provider id is selected", async () => {
    mocks.resolveAgentConfig.mockReturnValue({ memory: { search: { provider: "google" } } });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "google"
        ? {
            id: "openai-compatible",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValueOnce({
      provider: "google",
      model: "custom-google-embed",
      remote: { baseUrl: "http://google-memory.invalid/v1" },
      outputDimensionality: 512,
    });
    await runCapability("embedding", "create", "--provider", "google", "--text", "hello", "--json");
    expect(firstEmbeddingProviderCall()).toMatchObject({
      provider: "google",
      model: "custom-google-embed",
      remote: { baseUrl: "http://google-memory.invalid/v1" },
      outputDimensionality: 512,
    });
    expect(mocks.resolveMemorySearchConfig).toHaveBeenCalledTimes(1);
  });

  it.each(["ollama", "gemini"])(
    "keeps the standalone Ollama route when the memory provider is %s",
    async (memoryProvider) => {
      mocks.resolveAgentConfig.mockReturnValue({
        memory: { search: { provider: memoryProvider } },
      });
      mocks.getMemoryEmbeddingProvider.mockReturnValue({
        id: "ollama",
        defaultModel: "nomic-embed-text",
        create: async () => {
          throw new Error("not used");
        },
      });
      vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValue({
        provider: memoryProvider,
        model: "nomic-embed-text:proof",
        remote: { baseUrl: "http://memory.invalid/v1" },
        outputDimensionality: 512,
      });
      await runCapability(
        "embedding",
        "create",
        "--provider",
        "ollama",
        "--text",
        "hello",
        "--json",
      );
      expect(firstEmbeddingProviderCall()).toMatchObject({ provider: "ollama", model: "" });
      expect(firstEmbeddingProviderCall()).not.toHaveProperty("outputDimensionality");
      expect(firstEmbeddingProviderCall()).not.toHaveProperty("remote");
      expect(mocks.resolveMemorySearchConfig).not.toHaveBeenCalled();
    },
  );

  it("skips memory validation for an unrelated registered custom adapter", async () => {
    mocks.resolveAgentConfig.mockReturnValue({ memory: { search: { provider: "gemini" } } });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "embedding"
        ? {
            id: "openai-compatible",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    await runCapability(
      "embedding",
      "create",
      "--provider",
      "embedding",
      "--text",
      "hello",
      "--json",
    );
    expect(firstEmbeddingProviderCall()).toMatchObject({ provider: "embedding", model: "" });
    expect(mocks.resolveMemorySearchConfig).not.toHaveBeenCalled();
  });

  it("strips global provider-scoped defaults when the agent selects a different generic route", async () => {
    const globalSearch = {
      enabled: true,
      sources: ["memory"] as const,
      provider: "gemini",
      model: "global-gemini-embed",
      outputDimensionality: 7,
      remote: {
        baseUrl: "http://global-gemini.invalid/v1",
        apiKey: "global-gemini-key",
        headers: { "x-global-route": "gemini" },
      },
    };
    const config = {
      memory: { search: { ...globalSearch, sources: [...globalSearch.sources] } },
      agents: {
        ownership: "explicit",
        entries: {
          main: { memory: { search: { provider: "google", model: "agent-google-embed" } } },
        },
      },
      models: {
        providers: {
          google: {
            api: "openai-completions",
            baseUrl: "http://google.invalid/v1",
            models: [],
          },
          gemini: {
            api: "openai-completions",
            baseUrl: "http://gemini.invalid/v1",
            models: [],
          },
        },
      },
    } satisfies OpenClawConfig;
    mocks.loadConfig.mockReturnValue(config);
    mocks.resolveAgentConfig.mockReturnValue({
      memory: { search: { provider: "google", model: "agent-google-embed" } },
    });
    mocks.getMemoryEmbeddingProvider.mockImplementation((id) =>
      id === "google" || id === "gemini"
        ? {
            id: "openai-compatible",
            transport: "remote",
            create: async () => {
              throw new Error("not used");
            },
          }
        : undefined,
    );
    vi.mocked(mocks.resolveMemorySearchConfig, { partial: true }).mockReturnValueOnce({
      provider: "google",
      model: "agent-google-embed",
      outputDimensionality: 5,
    });
    await runCapability("embedding", "create", "--provider", "google", "--text", "hello", "--json");
    expect(firstEmbeddingProviderCall()).toMatchObject({
      provider: "google",
      model: "agent-google-embed",
      outputDimensionality: 5,
      remote: undefined,
    });
    const passedConfig = mocks.resolveMemorySearchConfig.mock.calls[0]?.[0] as {
      memory?: { search?: Record<string, unknown> };
    };
    expect(passedConfig.memory?.search).toMatchObject({
      enabled: true,
      sources: ["memory"],
    });
    expect(passedConfig.memory?.search).not.toHaveProperty("provider");
    expect(passedConfig.memory?.search).not.toHaveProperty("model");
    expect(passedConfig.memory?.search).not.toHaveProperty("remote");
    expect(passedConfig.memory?.search).not.toHaveProperty("outputDimensionality");
    expect(config.memory.search).toMatchObject({
      provider: "gemini",
      model: "global-gemini-embed",
      outputDimensionality: 7,
    });
  });

  registerEmbeddingCapabilityCliTests({
    embedBatch: mocks.embedBatch,
    closeProvider: closeEmbeddingProviderMock,
    providerCall: firstEmbeddingProviderCall,
    jsonOutput: firstJsonOutput,
    log: mocks.runtime.log,
    expectError: expectRuntimeErrorContains,
  });

  it.each([
    ["parent", "login", "beta", undefined],
    ["leaf", "status", "beta", undefined],
    ["leaf", "status", "retired", 'Unknown agent id "retired"'],
  ] as const)("routes %s model auth %s for agent %j", async (position, action, agent, error) => {
    mocks.loadConfig.mockReturnValue({
      agents: { entries: { alpha: {}, beta: {} }, ownership: "explicit" },
    });
    const args = action === "login" ? ["--provider", "openai"] : ["--json"];
    const run = runModelAuthWithAgent(position, action, agent, ...args);
    if (error) {
      await expect(run).rejects.toThrow("exit 1");
      expectRuntimeErrorContains(error);
      expect(mocks.modelsStatusCommand).not.toHaveBeenCalled();
      return;
    }
    await run;
    const command = action === "login" ? mocks.modelsAuthLoginCommand : mocks.modelsStatusCommand;
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining(
        action === "login" ? { provider: "openai", agent } : { json: true, agent },
      ),
      action === "login" ? mocks.runtime : expect.any(Object),
    );
  });

  it.each([true, false])(
    "inspects web provider state with explicit agent selection %s",
    async (scoped) => {
      mocks.loadConfig.mockReturnValue(
        scoped
          ? { agents: { ownership: "explicit", entries: { alpha: {}, beta: {} } } }
          : {
              tools: { web: { search: { provider: "gemini" }, fetch: { provider: "firecrawl" } } },
            },
      );
      const provider = { id: "openai", envVars: ["OPENAI_API_KEY"], requiresCredential: true };
      const search = await import("../web-search/runtime.js");
      const fetch = await import("../web-fetch/runtime.js");
      vi.mocked(search.listWebSearchProvidersAsync).mockResolvedValue(
        scoped
          ? ([provider] as never)
          : [
              { id: "brave", envVars: ["BRAVE_API_KEY"] } as never,
              { id: "gemini", envVars: ["GEMINI_API_KEY"] } as never,
            ],
      );
      vi.mocked(fetch.listWebFetchProviders).mockReturnValueOnce(
        scoped ? [] : [{ id: "firecrawl", envVars: ["FIRECRAWL_API_KEY"] } as never],
      );
      if (!scoped) {
        mocks.isWebSearchProviderConfigured.mockReturnValueOnce(false).mockReturnValueOnce(true);
        mocks.isWebFetchProviderConfigured.mockReturnValueOnce(true);
      }
      await runCapability("web", "providers", ...(scoped ? ["--agent", "beta"] : []), "--json");
      if (scoped) {
        expect(firstJsonOutput()).toMatchObject({ search: [{ id: "openai" }], fetch: [] });
        expect(mocks.isWebSearchProviderConfigured).toHaveBeenCalledWith({
          provider,
          config: mocks.loadConfig(),
          agentDir: "/tmp/agent-beta",
          authStore: { version: 1, profiles: {} },
        });
      } else {
        expect(firstJsonOutput()).toMatchObject({
          search: [
            { id: "brave", configured: false, selected: false },
            { id: "gemini", configured: true, selected: true },
          ],
          fetch: [{ id: "firecrawl", configured: true, selected: true }],
        });
      }
    },
  );
  it("reports structured web search failures and exits nonzero", async () => {
    const provider = "kitchen-sink-search";
    const message = "Kitchen Sink rate limit.";
    const runtime = await import("../web-search/runtime.js");
    vi.mocked(runtime.runWebSearch).mockResolvedValueOnce({
      provider,
      result: {
        ok: false,
        statusCode: 429,
        error: { code: "rate_limited", message },
        results: [],
      },
    });
    await expect(
      runCap("capability", "web", "search", "--query", "rate limit", "--json"),
    ).rejects.toThrow("exit 1");
    expect(firstJsonOutput()).toEqual(
      expect.objectContaining({
        ok: false,
        capability: "web.search",
        provider,
        error: message,
      }),
    );
  });

  it.each([
    { format: undefined, provider: undefined, interrupted: false },
    { format: "text", provider: "firecrawl", interrupted: true },
  ])(
    "fetches through the default tool with $format output",
    async ({ format, provider, interrupted }) => {
      const scope = new AsyncWorkScope();
      const result = {
        title: "Example Domain",
        text: "Example content",
        externalContent: { untrusted: true, source: "web_fetch", wrapped: true, provider },
      };
      const execute = vi.fn(async () => {
        if (interrupted) {
          scope.beginClose();
        }
        return { content: [], details: result };
      });
      const { createWebFetchTool } = await import("../agents/tools/web-fetch.js");
      vi.mocked(createWebFetchTool).mockReturnValueOnce({ execute } as never);

      await scope.run(() =>
        runCapability(
          "web",
          "fetch",
          "--url",
          "https://example.com",
          ...(format ? ["--format", format] : []),
          "--json",
        ),
      );

      expect(execute).toHaveBeenCalledExactlyOnceWith(
        "infer-web-fetch",
        { url: "https://example.com", extractMode: format },
        scope.signal,
      );
      expect(firstJsonOutput()).toEqual(
        interrupted
          ? undefined
          : expect.objectContaining({ provider: provider ?? "direct", outputs: [{ result }] }),
      );
    },
  );

  it.each([
    { enabled: false, provider: undefined },
    { enabled: false, provider: "firecrawl" },
    { enabled: true, provider: "nosuch" },
  ])("rejects fetch preflight ($enabled, $provider)", async ({ enabled, provider }) => {
    mocks.loadConfig.mockReturnValue({ tools: { web: { fetch: { enabled } } } });
    const args = cliOptions({ url: "https://example.com", provider, json: true });
    const run = runCapability("web", "fetch", ...args);
    await expect(run).rejects.toBeInstanceOf(ExpectedCliError);
    await expect(run).rejects.toThrow(enabled ? "not available" : "tools.web.fetch.enabled");
    expect(mocks.runtime.error).not.toHaveBeenCalled();
    expect(mocks.runtime.writeJson).not.toHaveBeenCalled();
  });

  it.each([
    {
      action: "search",
      config: { tools: { web: { search: { provider: "exa", enabled: true } } } },
      args: ["--query", "ping", "--limit", "3"],
    },
    {
      action: "fetch",
      config: { tools: { web: { fetch: { enabled: true } } } },
      args: ["--url", "https://example.com", "--format", "text"],
    },
  ])(
    "resolves selected web $action provider SecretRefs before execution",
    async ({ action, config, args }) => {
      const targets =
        action === "search"
          ? mocks.getCapabilityWebSearchCommandSecretTargets
          : mocks.getCapabilityWebFetchCommandSecretTargets;
      const keyPath = "plugins.entries.firecrawl.config.webSearch.apiKey";
      const scope = { targetIds: new Set([keyPath]), forcedActivePaths: new Set([keyPath]) };
      targets.mockReturnValueOnce(scope);
      const resolvedConfig = { ...config, resolved: true };
      mocks.loadConfig.mockReturnValue(config);
      mocks.resolveCommandConfigWithSecrets.mockResolvedValueOnce({
        resolvedConfig,
        effectiveConfig: resolvedConfig,
        diagnostics: [],
      });
      const search = await import("../web-search/runtime.js");
      const fetch = await import("../web-fetch/runtime.js");
      const execute = vi.fn(async () => ({ content: "ok" }));
      if (action === "search") {
        vi.mocked(search.runWebSearch).mockResolvedValueOnce({
          provider: "firecrawl",
          result: { results: [] },
        });
      } else {
        vi.mocked(fetch.resolveWebFetchDefinition).mockReturnValueOnce({
          provider: { id: "firecrawl" },
          definition: { execute },
        } as never);
      }
      await runCap("infer", "web", action, ...args, "--provider", "firecrawl", "--json");
      expect(targets).toHaveBeenCalledWith(config, { providerId: "firecrawl" });
      const resolution = mocks.resolveCommandConfigWithSecrets.mock.calls.at(-1)?.[0];
      expect(resolution).toMatchObject({
        commandName: `infer web ${action}`,
        targetIds: new Set(["plugins.entries.firecrawl.config.webSearch.apiKey"]),
        forcedActivePaths: new Set(["plugins.entries.firecrawl.config.webSearch.apiKey"]),
      });
      expect(resolution).not.toHaveProperty("allowedPaths");
      if (action === "search") {
        expect(search.runWebSearch).toHaveBeenCalledWith({
          config: resolvedConfig,
          providerId: "firecrawl",
          signal: undefined,
          args: { query: "ping", count: 3, limit: 3 },
        });
      } else {
        expect(fetch.resolveWebFetchDefinition).toHaveBeenCalledWith({
          config: resolvedConfig,
          providerId: "firecrawl",
        });
        expect(execute).toHaveBeenCalledExactlyOnceWith(
          { url: "https://example.com", extractMode: "text" },
          { signal: undefined },
        );
      }
    },
  );

  it("includes capabilitiesByModel in infer image providers output", async () => {
    const h3Capabilities = {
      generate: { maxCount: 10, supportsSize: true, supportsResolution: true },
      edit: { enabled: true, maxCount: 10, maxInputImages: 16, supportsSize: true },
    };
    mocks.listRuntimeImageGenerationProviders.mockReturnValueOnce([
      {
        id: "minimax",
        label: "MiniMax",
        defaultModel: "image-01",
        models: ["image-01", "MiniMax-H3-Image"],
        capabilities: {
          generate: { maxCount: 9, supportsSize: false },
          edit: { enabled: true, maxCount: 9, maxInputImages: 1, supportsSize: false },
        },
        capabilitiesByModel: { "MiniMax-H3-Image": h3Capabilities },
      } as never,
    ]);

    await runCap("infer", "image", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({
        id: "minimax",
        defaultModel: "image-01",
        models: ["image-01", "MiniMax-H3-Image"],
        capabilitiesByModel: { "MiniMax-H3-Image": h3Capabilities },
      }),
    ]);
  });

  it("lists image providers in the runtime's order with the runtime's readiness", async () => {
    mocks.listRuntimeImageGenerationProviders.mockReturnValueOnce([
      { id: "alpha", defaultModel: "a-1", capabilities: {}, isConfiguredAsync: async () => false },
      { id: "zeta", defaultModel: "z-1", capabilities: {}, isConfiguredAsync: async () => true },
    ] as never);

    await runCap("infer", "image", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "zeta", available: true, selected: true }),
      expect.objectContaining({ id: "alpha", available: false, selected: false }),
    ]);
  });

  it("lists audio providers in the order automatic transcription tries them", async () => {
    mocks.buildMediaUnderstandingRegistry.mockReturnValueOnce(
      new Map([
        ["alpha", { id: "alpha", capabilities: ["audio"], autoPriority: { audio: 10 } }],
        [
          "beta",
          {
            id: "beta",
            capabilities: ["audio"],
            autoPriority: { audio: 15 },
            transcribeAudioWithContext: async () => ({ text: "" }),
            isAudioConfigured: async () => false,
          },
        ],
        [
          "zeta",
          {
            id: "zeta",
            capabilities: ["audio"],
            autoPriority: { audio: 20 },
            transcribeAudioWithContext: async () => ({ text: "" }),
          },
        ],
      ]) as never,
    );

    await runCapability("audio", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "zeta", available: true, selected: true }),
      expect.objectContaining({ id: "alpha", available: false, selected: false }),
      expect.objectContaining({ id: "beta", available: false, selected: false }),
    ]);
  });

  it("lists the configured audio model's provider first, as transcription does", async () => {
    mocks.loadConfig.mockReturnValue({
      tools: { media: { models: [{ provider: "mistral", model: "voxtral-mini" }] } },
    });
    const ready = {
      capabilities: ["audio"],
      transcribeAudioWithContext: async () => ({ text: "" }),
    };
    mocks.buildMediaUnderstandingRegistry.mockReturnValueOnce(
      new Map([
        ["openai", { id: "openai", autoPriority: { audio: 10 }, ...ready }],
        ["mistral", { id: "mistral", autoPriority: { audio: 50 }, ...ready }],
      ]) as never,
    );

    await runCapability("audio", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "mistral", available: true, selected: true }),
      expect.objectContaining({ id: "openai", available: false, selected: false }),
    ]);
  });

  it("selects no provider row when a configured CLI entry runs first", async () => {
    mocks.loadConfig.mockReturnValue({
      tools: {
        media: {
          models: [
            { type: "cli", command: "node", args: ["{{MediaPath}}"], capabilities: ["audio"] },
            { provider: "zeta", model: "z-1" },
          ],
        },
      },
    });
    mocks.buildMediaUnderstandingRegistry.mockReturnValueOnce(
      new Map([
        [
          "zeta",
          {
            id: "zeta",
            capabilities: ["audio"],
            transcribeAudioWithContext: async () => ({ text: "" }),
          },
        ],
      ]) as never,
    );

    await runCapability("audio", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "zeta", available: true, selected: false }),
    ]);
  });

  it("skips an unusable configured video CLI entry when selecting the description provider", async () => {
    mocks.loadConfig.mockReturnValue({
      models: {
        providers: { vid: { baseUrl: "https://vid.example.test", apiKey: "test-key", models: [] } }, // pragma: allowlist secret
      },
      tools: {
        media: {
          models: [
            { type: "cli", command: " ", capabilities: ["video"] },
            { provider: "vid", model: "v-1" },
          ],
        },
      },
    });
    mocks.buildMediaUnderstandingRegistry.mockReturnValueOnce(
      new Map([
        ["vid", { id: "vid", capabilities: ["video"], describeVideo: async () => ({ text: "" }) }],
      ]) as never,
    );

    await runCapability("video", "providers", "--json");

    expect(firstJsonOutput()).toEqual(
      expect.objectContaining({
        description: [expect.objectContaining({ id: "vid", available: true, selected: true })],
      }),
    );
  });

  it("marks a media model configured through a provider alias as the selected provider", async () => {
    mocks.loadConfig.mockReturnValue({
      agents: { defaults: { mediaModels: { image: { primary: "alias-a/fixture-model" } } } },
    });
    mocks.listRuntimeImageGenerationProviders.mockReturnValueOnce([
      {
        id: "alpha",
        aliases: ["alias-a"],
        defaultModel: "a-1",
        capabilities: {},
        isConfiguredAsync: async () => false,
      },
      { id: "zeta", defaultModel: "z-1", capabilities: {}, isConfiguredAsync: async () => true },
    ] as never);

    await runCap("infer", "image", "providers", "--json");

    expect(firstJsonOutput()).toEqual([
      expect.objectContaining({ id: "alpha", available: true, selected: true }),
      expect.objectContaining({ id: "zeta", available: true, selected: false }),
    ]);
  });
});
