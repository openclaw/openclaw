import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { buildLlamaServerPreset } from "./llama-server-preset.js";
import { LLAMA_CPP_MODEL_RECIPES, resolveLlamaCppCatalogArtifact } from "./model-catalog.js";
import { authContext, GIB, mocks, tempRoot } from "./setup.test-support.js";

const { runLlamaCppSetup } = await import("./setup.js");

it.each([
  "qualified",
  "first-setup",
  "cached",
  "low-memory",
  "low-disk",
  "other-gpu",
  "other-target",
  "larger-context",
  "declined",
  "failed-download",
  "expert-preset",
  "expert-env",
])(
  "prepares the selected target with only a qualified, consented companion: %s",
  async (scenario) => {
    const model = structuredClone(
      LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.model.id === "muse-glimmer-30b-q4_k_m")!
        .model,
    );
    if (scenario === "other-target") {
      model.params = {
        ...model.params,
        modelPath: LLAMA_CPP_MODEL_RECIPES[0]!.model.params!.modelPath,
      };
    }
    if (scenario === "larger-context") {
      model.params = { ...model.params, contextSize: 131072 };
    }
    mocks.hardware.mockResolvedValue({
      ...(await mocks.hardware()),
      platform: "linux",
      arch: "x64",
      totalMemoryBytes: 64 * GIB,
      availableMemoryBytes: scenario === "low-memory" ? 22 * GIB : 60 * GIB,
      availableDiskBytes: scenario === "low-disk" ? 21_000_000_000 : 100 * GIB,
      accelerator: {
        kind: "cuda",
        devices: [
          {
            name: scenario === "other-gpu" ? "Other GPU" : "NVIDIA L40S",
            totalMemoryBytes: 48 * GIB,
            availableMemoryBytes: 44 * GIB,
            driverVersion: "580.65",
            computeCapability: 8.9,
          },
        ],
      },
    });
    if (scenario === "first-setup") {
      mocks.hardware.mockResolvedValue({
        ...(await mocks.hardware()),
        availableDiskBytes: 6 * GIB,
      });
    }
    const ctx = authContext(scenario !== "declined");
    if (scenario !== "first-setup") {
      ctx.config.models!.providers!["llama-cpp"]!.localService = { command: "/test/llama-server" };
    }
    ctx.config.models!.providers!["llama-cpp"]!.models = [model];
    let existingPreset: string | undefined;
    if (scenario === "expert-preset") {
      existingPreset = `version = 1\n[${model.id}]\nmodel = /custom/muse.gguf\nspec-type = draft-simple\nspec-draft-model = /custom/draft.gguf\n`;
      const presetPath = path.join(tempRoot, "models.ini");
      await fs.writeFile(presetPath, existingPreset);
      const provider = ctx.config.models!.providers!["llama-cpp"]!;
      provider.params = { ...provider.params, mediaModels: { ocr: "ocr", vision: "vision" } };
      provider.localService!.args = ["--models-preset", presetPath];
    }
    if (scenario === "expert-env") {
      ctx.config.models!.providers!["llama-cpp"]!.localService!.env = {
        LLAMA_ARG_SPEC_TYPE: "none",
      };
    }
    mocks.ensureModel.mockImplementation(async ({ source, download }) => {
      const companion = source.includes("DFlash2");
      if (companion && download && scenario === "failed-download") {
        throw new Error("checksum mismatch");
      }
      const cachedTarget = scenario === "first-setup" && source === model.params?.modelPath;
      if (!download && !(companion && scenario === "cached") && !cachedTarget) {
        throw new Error("not cached");
      }
      return path.join(
        tempRoot,
        resolveLlamaCppCatalogArtifact(source)?.fileName ?? "embedding.gguf",
      );
    });
    const result = await runLlamaCppSetup(ctx);
    if (scenario === "declined") {
      expect(result).toEqual({ profiles: [] });
      expect(mocks.ensureModel.mock.calls.some(([input]) => input.download)).toBe(false);
      return;
    }
    expect(result.defaultModel).toBe(`llama-cpp/${model.id}`);
    const prepared = mocks.prepareServer.mock.calls.at(-1)![0];
    const preset = buildLlamaServerPreset(existingPreset, prepared);
    const enabled = scenario === "qualified" || scenario === "first-setup" || scenario === "cached";
    expect(preset.includes("spec-type = draft-dflash2")).toBe(enabled);
    expect(preset).toContain(`ctx-size = ${scenario === "larger-context" ? 131072 : 65536}`);
    if (enabled) {
      const confirmation = vi.mocked(ctx.prompter.confirm).mock.calls[0]![0].message;
      expect(confirmation).toContain(scenario === "cached" ? "verified cache" : "1.65 GB download");
      if (scenario === "first-setup") {
        expect(confirmation).toContain("enable local memory search");
        expect(result.configPatch?.memory?.search?.provider).toBe("local");
        expect(ctx.config.memory).toBeUndefined();
      }
      expect(preset.slice(preset.indexOf("[embeddinggemma"))).not.toContain("spec-draft");
      const configured = {
        ...prepared,
        configuredChatModelIds: expectDefined(
          result.configPatch?.models?.providers?.["llama-cpp"]?.models,
          "configured chat models",
        ).map((configuredModel) => configuredModel.id),
      };
      const targetOnly = buildLlamaServerPreset(preset, {
        ...configured,
        chatModel: { ...configured.chatModel, draft: undefined },
      });
      expect(targetOnly).not.toContain("spec-draft");
      expect(targetOnly).not.toContain("spec-type");
      const custom = preset
        .replace("; OpenClaw managed draft companion\n", "")
        .replace(/spec-draft-model = [^\n]+/u, "spec-draft-model = /custom/draft.gguf");
      expect(
        buildLlamaServerPreset(custom, {
          ...configured,
          chatModel: { ...configured.chatModel, draft: undefined },
        }),
      ).toContain("spec-draft-model = /custom/draft.gguf");
      const automaticSetup = buildLlamaServerPreset(custom, configured);
      expect(automaticSetup).toContain("spec-draft-model = /custom/draft.gguf");
      expect(automaticSetup).not.toContain("; OpenClaw managed draft companion");
    }
    if (scenario.startsWith("expert-")) {
      expect(mocks.ensureModel.mock.calls.some(([input]) => input.source.includes("DFlash2"))).toBe(
        false,
      );
      if (existingPreset) {
        expect(preset).toContain("spec-draft-model = /custom/draft.gguf");
      }
    }
    if (scenario === "cached") {
      expect(
        mocks.ensureModel.mock.calls.some(
          ([input]) => input.download && input.source.includes("DFlash2"),
        ),
      ).toBe(false);
    }
    if (scenario === "failed-download") {
      expect(ctx.prompter.note).toHaveBeenCalledWith(
        expect.stringContaining("Using Muse Glimmer 30B"),
        expect.any(String),
      );
    }
  },
);
