import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  DEFAULT_LLAMA_CPP_MODEL_ID,
  DEFAULT_LLAMA_CPP_MODEL_SHA256,
  DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  LLAMA_CPP_PROVIDER_ID,
} from "./defaults.js";
import { resolveManagedLlamaServerPaths, selectLlamaServerAsset } from "./llama-server-assets.js";
import { resolveLlamaCppModelCandidates } from "./model-catalog.js";
import { formatLlamaServerRuntimeError } from "./runtime-error.js";
import { authContext, config, GIB, mocks, modelPath, tempRoot } from "./setup.test-support.js";

const { detectLlamaCppSetup, prepareLlamaCppSetup, runLlamaCppSetup } = await import("./setup.js");
const { UnsupportedLlamaServerHostError } = await import("./llama-server-install.js");

it("reclaims stale model and runtime staging before measuring setup disk space", async () => {
  const ctx = authContext(true);
  providerFor(ctx.config).localService = localService();
  ctx.config.memory = localMemory();
  vi.stubEnv("OPENCLAW_STATE_DIR", tempRoot);
  const runtimeDir = path.join(tempRoot, "tools", "llama.cpp");
  const staleModel = path.join(
    tempRoot,
    `${DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE}.partial-${randomUUID()}`,
  );
  const unrelated = path.join(tempRoot, `notes.txt.partial-${randomUUID()}`);
  const customModel = path.join(tempRoot, `personal.gguf.partial-${randomUUID()}`);
  ctx.config.memory = localMemory(customModel);
  const staleRuntime = path.join(runtimeDir, `.extract-${randomUUID()}`);
  const old = new Date(Date.now() - 11 * 60_000);
  try {
    await fs.mkdir(staleRuntime, { recursive: true });
    await fs.writeFile(staleModel, "partial");
    await fs.utimes(staleModel, old, old);
    await fs.utimes(staleRuntime, old, old);
    for (const file of [unrelated, customModel]) {
      await fs.writeFile(file, "GGUFkeep");
      await fs.utimes(file, old, old);
    }
    const cancelled = new Error("setup cancelled");
    await expect(
      runLlamaCppSetup({ ...ctx, embeddingOnly: true, signal: AbortSignal.abort(cancelled) }),
    ).rejects.toBe(cancelled);
    expect(await fs.readFile(staleModel, "utf8")).toBe("partial");
    const hardware = mocks.hardware.getMockImplementation()!;
    mocks.hardware.mockImplementationOnce(async (...args) => {
      await expect(fs.stat(staleModel)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(staleRuntime)).rejects.toMatchObject({ code: "ENOENT" });
      return await hardware(...args);
    });

    const result = await runLlamaCppSetup({ ...ctx, embeddingOnly: true });

    expect(result.configPatch?.models?.providers?.["llama-cpp"]?.localService).toBeDefined();
    for (const file of [unrelated, customModel]) {
      expect(await fs.readFile(file, "utf8")).toBe("GGUFkeep");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

const CUSTOM_EMBEDDING_MODEL =
  "hf:ggml-org/embeddinggemma-300M-qat-q4_0-GGUF/embeddinggemma-300M-qat-Q4_0.gguf";
const OTHER_CUSTOM_EMBEDDING_MODEL = "hf:example/other-embedding-GGUF/other-Q4_K_M.gguf";
const MISSING_LIBRARY_ERROR = formatLlamaServerRuntimeError(
  new Error(
    "Command failed: /tmp/llama-server --version\n/tmp/llama-server: error while loading shared libraries: libgomp.so.1: cannot open shared object file: No such file or directory",
  ),
);
function localMemory(embeddingPath?: string) {
  return {
    search: {
      provider: "local" as const,
      ...(embeddingPath && { local: { modelPath: embeddingPath } }),
    },
  };
}
function requestUnconfiguredLocalMemory(ctx: ProviderAuthContext, embeddingPath?: string): void {
  ctx.config.memory = localMemory(embeddingPath);
  delete ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
}
function providerFor(cfg: ProviderAuthContext["config"]) {
  const provider = cfg.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  assert.ok(provider, "missing fixture provider");
  return provider;
}
function makeModel(
  id: string,
  overrides: Partial<ModelDefinitionConfig> = {},
): ModelDefinitionConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
    ...overrides,
  };
}
function localService(prefix = ""): { command: string; args: [string, string]; healthUrl: string } {
  return {
    command: path.join(tempRoot, `${prefix}llama-server`),
    args: ["--models-preset", path.join(tempRoot, `${prefix}models.ini`)],
    healthUrl: "http://127.0.0.1:19432/health",
  };
}
async function installedConfig() {
  const cfg = config();
  const provider = providerFor(cfg);
  const service = (provider.localService = localService());
  await Promise.all([
    fs.writeFile(service.command, "binary"),
    fs.writeFile(service.args[1], "version = 1"),
    fs.writeFile(modelPath, "GGUF"),
  ]);
  return cfg;
}
function expectConfirmation(ctx: ProviderAuthContext, message: string) {
  expect(ctx.prompter.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining(message) }),
  );
}
function expectNoDownload() {
  expect(mocks.ensureModel).not.toHaveBeenCalledWith(expect.objectContaining({ download: true }));
}
function expectPrepared(properties: Record<string, unknown>) {
  expect(mocks.prepareServer).toHaveBeenCalledWith(expect.objectContaining(properties));
}
async function expectSkipped(ctx: ProviderAuthContext, reason: string | RegExp) {
  await expect(runLlamaCppSetup(ctx)).rejects.toThrow(WizardCancelledError);
  expect(ctx.prompter.note).toHaveBeenCalledWith(
    typeof reason === "string" ? expect.stringContaining(reason) : expect.stringMatching(reason),
    "Setup skipped",
  );
  expect(ctx.prompter.confirm).not.toHaveBeenCalled();
}
async function getSetupError(): Promise<Error> {
  const failure = await runLlamaCppSetup(authContext(true)).catch((error: unknown) => error);
  assert.ok(failure instanceof Error, "Expected setup to reject with an Error");
  return failure;
}

describe("llama.cpp managed setup", () => {
  it("selects the downloaded embedding model only after accepting first managed setup", async () => {
    const declined = authContext(false);
    await expect(runLlamaCppSetup(declined)).rejects.toThrow(WizardCancelledError);
    expect(declined.config.memory).toBeUndefined();

    const accepted = authContext(true);
    const result = await runLlamaCppSetup(accepted);
    expect(result.configPatch?.memory?.search).toMatchObject({
      provider: "local",
      local: { modelPath: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL },
    });
    expectConfirmation(accepted, "enable local memory search");
    expect(accepted.config.memory).toBeUndefined();
  });

  it.each(["provider", "disabled", "agent", "managed"])(
    "does not enable local memory over existing %s settings",
    async (existing) => {
      const ctx = authContext(true);
      if (existing === "provider") {
        ctx.config.memory = { search: { provider: "openai" } };
      } else if (existing === "disabled") {
        ctx.config.memory = { search: { enabled: false } };
      } else if (existing === "agent") {
        ctx.config.agents = { entries: { main: { memory: { search: { provider: "openai" } } } } };
      } else {
        providerFor(ctx.config).localService = localService();
      }
      const result = await runLlamaCppSetup(ctx);
      expect(result.configPatch?.memory?.search?.provider).not.toBe("local");
      expect(result.configPatch?.memory?.search?.enabled).not.toBe(true);
    },
  );
  it("reports embedding download rates before stopping setup progress", async () => {
    vi.mocked(os.totalmem).mockReturnValue(4 * GIB);
    const ctx = authContext(true);
    requestUnconfiguredLocalMemory(ctx, CUSTOM_EMBEDDING_MODEL);
    const stopped = vi.fn();
    vi.mocked(ctx.prompter.progress).mockReturnValue({
      update: mocks.progressUpdate,
      stop: stopped,
    });
    const existingEnsure = mocks.ensureModel.getMockImplementation()!;
    mocks.ensureModel.mockImplementation(
      async (options: Parameters<typeof import("./managed-server.js").ensureLlamaCppModel>[0]) => {
        if (!options.download || options.source !== CUSTOM_EMBEDDING_MODEL) {
          return existingEnsure(options);
        }
        const report = options.onProgress;
        assert.ok(report, "Selected setup download has no progress callback");
        expect(stopped).not.toHaveBeenCalled();
        report({ downloadedSize: 1_000_000, totalSize: 3_000_000, bytesPerSecond: 100_000_000 });
        return existingEnsure(options);
      },
    );
    await runLlamaCppSetup(ctx);
    expect(stopped).toHaveBeenCalledExactlyOnceWith("Managed llama.cpp server prepared");
    expect(mocks.progressUpdate).toHaveBeenCalledWith(
      "Downloading configured embedding model… 33% (0.0/0.0 GB, 100 MB/s)",
    );
  });

  it("reuses a downloaded recommendation after cancelled activation with little free disk", async () => {
    mocks.hardware.mockResolvedValue({
      ...(await mocks.hardware()),
      totalMemoryBytes: 8 * GIB,
      availableMemoryBytes: 8 * GIB,
      availableDiskBytes: 3 * GIB,
      availableRuntimeDiskBytes: 3 * GIB,
    });
    const recipe = resolveLlamaCppModelCandidates(await mocks.hardware(), "metal").recipes.at(-1)!;
    mocks.ensureModel.mockImplementation(async ({ source, cacheDir }) => {
      if (cacheDir !== tempRoot) {
        throw new Error("not cached here");
      }
      if (source === recipe.model.params?.modelPath) {
        return modelPath;
      }
      if (source === DEFAULT_LLAMA_CPP_EMBEDDING_MODEL) {
        return path.join(tempRoot, "embedding.gguf");
      }
      throw new Error("not cached");
    });
    const ctx = authContext(true);
    const provider = providerFor(ctx.config);
    provider.localService = { command: path.join(tempRoot, "llama-server") };
    const result = await runLlamaCppSetup(ctx);
    expect(result.defaultModel).toBe(`llama-cpp/${recipe.model.id}`);
    expectConfirmation(ctx, `Use cached ${recipe.model.name}`);
    expectPrepared({
      chatModel: expect.objectContaining({ id: recipe.model.id, path: modelPath }),
    });
  });

  function useRadeon(hasAmdRenderNode = true) {
    mocks.hardware.mockResolvedValue({
      platform: "linux",
      arch: "x64",
      accelerator: { kind: "cpu", reason: "No NVIDIA device" },
      hasAmdRenderNode,
      totalMemoryBytes: 4 * GIB,
      availableMemoryBytes: 4 * GIB,
      sharedDisk: true,
      availableDiskBytes: 20 * GIB,
      availableRuntimeDiskBytes: 20 * GIB,
    });
  }

  it.each([true, false])(
    "preserves Vulkan after losing access (unattended=$0)",
    async (embeddingOnly) => {
      useRadeon(false);
      const ctx = authContext(false);
      ctx.config.memory = localMemory();
      const asset = selectLlamaServerAsset("linux", "x64", { kind: "vulkan" });
      providerFor(ctx.config).localService = {
        ...localService(),
        command: resolveManagedLlamaServerPaths(asset).command,
        env: { GGML_VK_VISIBLE_DEVICES: "0" },
      };
      const setup = runLlamaCppSetup({ ...ctx, embeddingOnly });
      if (embeddingOnly) {
        await setup;
        expectPrepared({ asset, localService: providerFor(ctx.config).localService });
        expect(ctx.prompter.confirm).not.toHaveBeenCalled();
      } else {
        await expect(setup).rejects.toThrow(WizardCancelledError);
        expectConfirmation(ctx, "Switch llama.cpp to CPU?");
        expect(mocks.ensureServerInstalled).not.toHaveBeenCalled();
      }
    },
  );

  it("uses the chosen Vulkan backend for managed chat with CPU-tier sizing", async () => {
    useRadeon();
    mocks.hardware.mockResolvedValue({
      ...(await mocks.hardware()),
      totalMemoryBytes: 64 * GIB,
      availableMemoryBytes: 60 * GIB,
      availableDiskBytes: 100 * GIB,
    });
    const ctx = authContext(true);
    requestUnconfiguredLocalMemory(ctx);
    const result = await runLlamaCppSetup(ctx);
    expectConfirmation(ctx, "using the AMD Vulkan runtime");
    expectPrepared({ asset: expect.objectContaining({ backend: "vulkan" }) });
    expect(result.defaultModel).toBe("llama-cpp/qwen3.5-9b-q4_k_m");
  });

  it("explains that a cached model's preset can prevent Vulkan offload", async () => {
    useRadeon();
    const ctx = authContext(true);
    const provider = providerFor(ctx.config);
    const service = localService();
    provider.localService = service;
    provider.models = [makeModel("chat", { params: { modelPath } })];
    await fs.writeFile(modelPath, "GGUF");
    await fs.writeFile(
      service.args[1],
      `version = 1\n[chat]\nmodel = ${modelPath}\ngpu-layers = 0\n`,
    );

    await runLlamaCppSetup(ctx);

    expect(ctx.prompter.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: expect.stringMatching(/Vulkan runtime.*presets.*prevent GPU offload/u),
      }),
    );
    expectPrepared({
      asset: expect.objectContaining({ backend: "vulkan" }),
      chatModel: expect.objectContaining({ id: "chat", path: modelPath }),
    });
  });

  it.each<{ inherited: string; env: Record<string, string>; prompt: RegExp }>([
    {
      inherited: "all",
      env: { LLAMA_ARG_DEVICE: "none" },
      prompt: /LLAMA_ARG_DEVICE=none.*CPU.*Vulkan/u,
    },
    {
      inherited: "all",
      env: { LLAMA_ARG_N_GPU_LAYERS: "0" },
      prompt: /LLAMA_ARG_N_GPU_LAYERS=0.*offload.*Vulkan/u,
    },
    { inherited: "0", env: {}, prompt: /LLAMA_ARG_N_GPU_LAYERS=0.*offload.*Vulkan/u },
    {
      inherited: "all",
      env: { LLAMA_ARG_DEVICE: "none", LLAMA_ARG_N_GPU_LAYERS: "0" },
      prompt: /LLAMA_ARG_DEVICE=none.*CPU.*LLAMA_ARG_N_GPU_LAYERS=0.*offload.*Vulkan/u,
    },
    {
      inherited: "0",
      env: { LLAMA_ARG_N_GPU_LAYERS: "all" },
      prompt: /^Use the verified Vulkan runtime/u,
    },
  ])(
    "discloses effective offload limits before Vulkan opt-in: $env",
    async ({ inherited, env, prompt }) => {
      useRadeon();
      const ctx = authContext(true);
      ctx.config.memory = localMemory();
      const service = { ...localService(), env: { ...env } };
      providerFor(ctx.config).localService = service;
      vi.stubEnv("LLAMA_ARG_N_GPU_LAYERS", inherited);
      try {
        const result = await runLlamaCppSetup(ctx);
        expect(ctx.prompter.confirm).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ message: expect.stringMatching(prompt) }),
        );
        expectPrepared({
          asset: expect.objectContaining({ backend: "vulkan" }),
          localService: service,
        });
        expect(result.configPatch?.models?.providers?.["llama-cpp"]?.localService?.env).toEqual(
          env,
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("stops before preparing models if AMD Vulkan initialization fails", async () => {
    useRadeon();
    const ctx = authContext(true);
    ctx.config.memory = localMemory();
    const service = { ...localService(), env: { GGML_VK_VISIBLE_DEVICES: "1" } };
    providerFor(ctx.config).localService = service;
    mocks.ensureServerInstalled.mockRejectedValueOnce(new Error("No AMD Vulkan device"));
    await expect(runLlamaCppSetup(ctx)).rejects.toThrow("No AMD Vulkan device");
    expect(mocks.ensureServerInstalled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        asset: expect.objectContaining({ backend: "vulkan" }),
        localService: service,
      }),
    );
    expect(mocks.prepareServer).not.toHaveBeenCalled();
    expectNoDownload();
  });

  it.each([
    { interactive: true, accept: true, expected: "vulkan" },
    { interactive: true, accept: false, expected: "cpu" },
    { interactive: false, accept: true, expected: "cpu" },
  ])(
    "prepares $expected embeddings on Radeon (interactive=$interactive, opt-in=$accept)",
    async ({ interactive, accept, expected }) => {
      const ctx = authContext(true);
      requestUnconfiguredLocalMemory(ctx);
      useRadeon();
      vi.mocked(ctx.prompter.confirm).mockImplementation(async ({ message }) =>
        message.includes("Vulkan") ? accept : true,
      );
      const result = await runLlamaCppSetup({ ...ctx, embeddingOnly: !interactive });
      if (interactive) {
        expect(ctx.prompter.confirm).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining("Vulkan"),
            initialValue: false,
          }),
        );
      } else {
        expect(ctx.prompter.confirm).not.toHaveBeenCalled();
      }
      expectPrepared({
        asset: expect.objectContaining({ backend: expected }),
        chatModel: { mode: "remove" },
      });
      expect(result.defaultModel).toBeUndefined();
    },
  );

  it("makes CPU execution explicit when the NVIDIA host lacks a verified CUDA build", async () => {
    mocks.hardware.mockResolvedValue({
      ...(await mocks.hardware()),
      platform: "linux",
      arch: "x64",
      totalMemoryBytes: 64 * GIB,
      availableMemoryBytes: 60 * GIB,
      accelerator: {
        kind: "cuda",
        devices: [
          {
            name: "GPU",
            totalMemoryBytes: 48 * GIB,
            availableMemoryBytes: 48 * GIB,
            driverVersion: "580.65",
          },
        ],
      },
    });
    const ctx = authContext(false);
    await expect(runLlamaCppSetup(ctx)).rejects.toThrow(WizardCancelledError);
    expectConfirmation(ctx, "so models will run on the CPU");
    expectConfirmation(ctx, "verified CPU runtime");
    expect(mocks.prepareServer).not.toHaveBeenCalled();
    expectNoDownload();
  });

  it("keeps the current model and credentials intact when preparation fails", async () => {
    const ctx = authContext(true);
    ctx.config.agents = { defaults: { model: { primary: "openai/gpt-5.4" } } };
    const previous = structuredClone(ctx.config);
    mocks.prepareServer.mockRejectedValue(new Error("runtime installation failed"));
    await expect(runLlamaCppSetup(ctx)).rejects.toThrow("runtime installation failed");
    expect(ctx.config).toEqual(previous);
    expect(mocks.removeProfiles).not.toHaveBeenCalled();
  });

  it.each(["ensureServerInstalled", "prepareServer"] as const)(
    "reports unsupported hosts without retry advice during %s",
    async (stage) => {
      const detail = "The verified llama-server build requires macOS 13.3+";
      mocks[stage].mockRejectedValueOnce(new UnsupportedLlamaServerHostError(detail));
      const setup = runLlamaCppSetup(authContext(true));
      await expect(setup).rejects.toThrow(
        `Managed llama.cpp setup is unavailable on this host. ${detail}`,
      );
      await expect(setup).rejects.not.toThrow("retry");
      if (stage === "ensureServerInstalled") {
        expectNoDownload();
        expect(mocks.prepareServer).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["ensureServerInstalled", "prepareServer"] as const)(
    "reports missing shared libraries without doctor advice during %s",
    async (stage) => {
      mocks[stage].mockRejectedValueOnce(MISSING_LIBRARY_ERROR);
      const { message } = await getSetupError();
      expect(message).toMatch(
        /^Managed llama\.cpp setup failed\. Missing llama-server shared library libgomp\.so\.1\./u,
      );
      expect(message).not.toContain("openclaw doctor");
      if (stage === "ensureServerInstalled") {
        expectNoDownload();
        expect(mocks.prepareServer).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["an ordinary installation failure", new Error("runtime installation failed")],
    [
      "an unclassified startup failure",
      formatLlamaServerRuntimeError(
        new Error("Command failed: /tmp/llama-server --version\nllama-server: invalid argument"),
      ),
    ],
    ["an ordinary error with missing-library text", new Error(MISSING_LIBRARY_ERROR.message)],
  ] as const)("keeps doctor advice for %s", async (_scenario, error) => {
    const detail = error.message;
    mocks.ensureServerInstalled.mockRejectedValueOnce(error);
    const { message } = await getSetupError();
    expect(message).toBe(
      `Managed llama.cpp setup failed. Run openclaw doctor, fix the reported runtime or model issue, then retry. ${detail}`,
    );
  });

  it("pins the default model identity and integrity", () => {
    expect(DEFAULT_LLAMA_CPP_MODEL_URI).toBe(
      "hf:unsloth/gemma-4-E4B-it-GGUF/gemma-4-E4B-it-Q4_K_M.gguf",
    );
    expect(DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES).toBe(4_977_171_584);
    expect(DEFAULT_LLAMA_CPP_MODEL_SHA256).toMatch(/^[a-f\d]{64}$/u);
  });

  it("keeps app discovery read-only", async () => {
    await expect(detectLlamaCppSetup({ config: config(), env: {} })).resolves.toBeNull();
    expectNoDownload();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it("detects a fully prepared managed server", async () => {
    const cfg = await installedConfig();
    providerFor(cfg).models[0] = makeModel("custom", { name: "Custom", params: { modelPath } });
    await expect(detectLlamaCppSetup({ config: cfg, env: {} })).resolves.toEqual({
      modelRef: "llama-cpp/custom",
      detail: "Managed llama.cpp server ready",
    });
  });

  it("does not detect chat from a cached model when the managed inventory is empty", async () => {
    const cfg = await installedConfig();
    const cachedDefault = path.join(tempRoot, DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE);
    await fs.writeFile(cachedDefault, "GGUF");
    await expect(detectLlamaCppSetup({ config: cfg, env: {} })).resolves.toBeNull();
    await expect(
      prepareLlamaCppSetup({
        config: cfg,
        env: {},
        modelRef: `${LLAMA_CPP_PROVIDER_ID}/${DEFAULT_LLAMA_CPP_MODEL_ID}`,
      }),
    ).resolves.toBeNull();
  });

  it("does not offer installed OCR or vision models as a chat setup candidate", async () => {
    const cfg = await installedConfig();
    const provider = providerFor(cfg);
    provider.params = {
      ...provider.params,
      mediaModels: { ocr: "ocr-model", vision: "vision-model" },
    };
    provider.models = ["ocr-model", "vision-model"].map((id) =>
      makeModel(id, { input: ["text", "image"], params: { modelPath } }),
    );
    await expect(detectLlamaCppSetup({ config: cfg, env: {} })).resolves.toBeNull();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it.each([
    { total: 4, available: 4, reason: /below every recommended recipe.*Freeing memory cannot/su },
    { total: 8, available: 3, reason: /3 GiB available now.*needs about 6 GiB available/su },
  ])(
    "explains the memory refusal without downloading ($total/$available GiB)",
    async ({ total, available, reason }) => {
      mocks.hardware.mockResolvedValue({
        ...(await mocks.hardware()),
        totalMemoryBytes: total * GIB,
        availableMemoryBytes: available * GIB,
      });
      const ctx = authContext(true);
      await expectSkipped(ctx, reason);
      expect(ctx.prompter.note).toHaveBeenCalledWith(
        expect.stringMatching(
          /embedding-only.*0\.3 GB.*memory\.search\.provider.*local.*models auth login --provider llama-cpp --method local/su,
        ),
        "Setup skipped",
      );
      expectNoDownload();
    },
  );

  it("uses the configured embedding model during chat setup", async () => {
    vi.mocked(os.totalmem).mockReturnValue(16 * GIB);
    const ctx = authContext(true);
    requestUnconfiguredLocalMemory(ctx, CUSTOM_EMBEDDING_MODEL);
    ctx.config.agents = {
      entries: {
        alpha: { memory: localMemory() },
        beta: { memory: localMemory() },
      },
    };
    await runLlamaCppSetup(ctx);
    expectConfirmation(ctx, "your configured local embedding model");
    expect(mocks.ensureModel).toHaveBeenCalledWith(
      expect.objectContaining({
        source: CUSTOM_EMBEDDING_MODEL,
        download: true,
      }),
    );
    expectPrepared({ embeddingModelPath: path.join(tempRoot, "embedding.gguf") });
    const customDownload = mocks.ensureModel.mock.calls.find(
      ([options]) => options.source === CUSTOM_EMBEDDING_MODEL && options.download === true,
    );
    if (!customDownload) {
      throw new Error("configured embedding download was not requested");
    }
    customDownload[0].onProgress({
      downloadedSize: 150_000_000,
      totalSize: 300_000_000,
      bytesPerSecond: 12_000_000,
    });
    expect(mocks.progressUpdate).toHaveBeenCalledWith(
      expect.stringContaining("Downloading configured embedding model"),
    );
  });

  it("requires consent before embedding-only setup", async () => {
    vi.mocked(os.totalmem).mockReturnValue(4 * GIB);
    const ctx = authContext(false);
    requestUnconfiguredLocalMemory(ctx);
    await expect(runLlamaCppSetup(ctx)).rejects.toThrow(WizardCancelledError);
    expectConfirmation(ctx, "only the local embedding model");
    expectNoDownload();
  });

  it("stops embedding-only setup when local-memory agents use different models", async () => {
    vi.mocked(os.totalmem).mockReturnValue(4 * GIB);
    const ctx = authContext(true);
    delete ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
    ctx.config.agents = {
      entries: {
        alpha: { memory: localMemory(CUSTOM_EMBEDDING_MODEL) },
        beta: { memory: localMemory(OTHER_CUSTOM_EMBEDDING_MODEL) },
      },
    };
    await expectSkipped(ctx, "different local embedding models");
    expectNoDownload();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
    expect(mocks.removeProfiles).not.toHaveBeenCalled();
  });

  it("does not replace an external llama.cpp provider used as an agent primary", async () => {
    vi.mocked(os.totalmem).mockReturnValue(4 * GIB);
    const ctx = authContext(true);
    ctx.config.memory = { search: { provider: "local" } };
    ctx.config.agents = {
      defaults: { model: { primary: "openai/gpt-5.4" } },
      entries: { helper: { model: { primary: "llama-cpp/external-chat" } } },
    };
    const provider = providerFor(ctx.config);
    provider.models = [makeModel("external-chat", { name: "External chat" })];
    await expectSkipped(ctx, "existing llama.cpp server");
    expectNoDownload();
    expect(ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID]).toBe(provider);
  });

  it("does not replace a managed llama.cpp provider used as an agent subagent model", async () => {
    vi.mocked(os.totalmem).mockReturnValue(4 * GIB);
    const ctx = authContext(true);
    ctx.config.memory = { search: { provider: "local" } };
    ctx.config.agents = {
      defaults: { model: { primary: "openai/gpt-5.4" } },
      entries: { helper: { subagents: { model: "llama-cpp/external-chat" } } },
    };
    const provider = providerFor(ctx.config);
    provider.localService = localService();
    provider.models = [makeModel("external-chat", { name: "Managed chat" })];
    await expectSkipped(ctx, "Check params.modelPath");
    expect(ctx.config.models?.providers?.[LLAMA_CPP_PROVIDER_ID]).toBe(provider);
  });

  it("requires consent before installing and downloading", async () => {
    const ctx = authContext(false);
    await expect(runLlamaCppSetup(ctx)).rejects.toThrow(WizardCancelledError);
    expectConfirmation(ctx, "verified METAL runtime");
    expectNoDownload();
  });

  it("preserves custom model config when refreshing an existing managed server", async () => {
    const customModelPath = path.join(tempRoot, "custom.gguf");
    await fs.writeFile(customModelPath, "GGUF");
    const ctx = authContext(true);
    const provider = providerFor(ctx.config);
    provider.localService = localService("old-");
    provider.timeoutSeconds = 321;
    provider.models = [
      makeModel("custom", {
        name: "Custom model",
        reasoning: true,
        contextWindow: 32_768,
        maxTokens: 4096,
        params: { modelPath: customModelPath, contextSize: 16_384 },
      }),
    ];
    const result = await runLlamaCppSetup(ctx);
    const managed = result.configPatch?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
    expect(managed?.timeoutSeconds).toBe(321);
    expect(managed?.models?.[0]).toEqual(provider.models[0]);
    expectPrepared({
      chatModel: expect.objectContaining({
        mode: "configure",
        id: "custom",
        path: customModelPath,
      }),
    });
  });

  it("replaces external endpoint state when switching to managed setup", async () => {
    const ctx = authContext(true);
    ctx.agentDir = path.join(tempRoot, "agent");
    ctx.config.auth = {
      profiles: { "llama-cpp:default": { provider: "llama-cpp", mode: "api_key" } },
      order: { "llama-cpp": ["llama-cpp:default"] },
    };
    const provider = providerFor(ctx.config);
    provider.baseUrl = "http://127.0.0.1:8080/v1";
    provider.apiKey = "external-key";
    provider.auth = "api-key";
    provider.headers = { Authorization: "Bearer external-header" };
    provider.params = { endpointOnly: true };
    provider.models = [makeModel("external-model", { name: "External model" })];
    const result = await runLlamaCppSetup(ctx);
    const managed = result.configPatch?.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
    expect(managed).toMatchObject({
      baseUrl: "http://127.0.0.1:19432/v1",
      localService: { command: path.join(tempRoot, "llama-server") },
    });
    expect(managed).not.toHaveProperty("apiKey");
    expect(managed).not.toHaveProperty("auth");
    expect(managed).not.toHaveProperty("headers");
    expect(managed).not.toHaveProperty("params");
    expect(managed?.models?.some((model) => model.id === "external-model")).toBe(false);
    expect(result.configPatch?.auth).toEqual({
      profiles: { "llama-cpp:default": undefined },
      order: { "llama-cpp": undefined },
    });
    expect(mocks.removeProfiles).not.toHaveBeenCalled();
    expectPrepared({ isolated: true });
    expect(mocks.ensureModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ cacheDir: tempRoot }),
    );
  });
});
