import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LEGACY_LLAMA_CPP_EMBEDDING_MODEL } from "./defaults.js";
import { buildLlamaServerPreset } from "./llama-server-preset.js";
import { LLAMA_CPP_MODEL_RECIPES, resolveLlamaCppCatalogArtifact } from "./model-catalog.js";
import { authContext, GIB, mocks, tempRoot } from "./setup.test-support.js";

const { runLlamaCppSetup } = await import("./setup.js");
const draft = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.draft!;

it.each([
  "qualified",
  "first-setup",
  "cached",
  "turn-off",
  "off",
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
    const ctx = authContext(scenario !== "declined");
    const confirm = vi.mocked(ctx.prompter.confirm);
    if (scenario === "off" || scenario === "turn-off") {
      confirm.mockImplementation(
        async ({ message }) => !message.startsWith("Also install the speed-up model?"),
      );
    }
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
    if (scenario === "turn-off") {
      const presetPath = path.join(tempRoot, "active.ini");
      await fs.writeFile(
        presetPath,
        buildLlamaServerPreset(undefined, {
          chatModel: {
            mode: "configure",
            id: model.id,
            path: path.join(tempRoot, "muse.gguf"),
            contextSize: 65536,
            draft: { recipe: draft, path: path.join(tempRoot, draft.artifact.fileName) },
          },
          embeddingModelPath: path.join(tempRoot, "embedding.gguf"),
        }),
      );
      ctx.config.models!.providers!["llama-cpp"]!.localService!.args = [
        "--models-preset",
        presetPath,
      ];
      ctx.config.memory = { search: { provider: "local" } };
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
      if (!download && !(companion && (scenario === "cached" || scenario === "turn-off"))) {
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
    const question = confirm.mock.calls.find(([input]) =>
      input.message.startsWith("Also install the speed-up model?"),
    )?.[0];
    if (scenario === "first-setup") {
      expect(result.defaultModel).toBe(`llama-cpp/${LLAMA_CPP_MODEL_RECIPES[0]!.model.id}`);
      expect(question).toBeUndefined();
      return;
    }
    expect(result.defaultModel).toBe(`llama-cpp/${model.id}`);
    const prepared = mocks.prepareServer.mock.calls.at(-1)![0];
    const preset = buildLlamaServerPreset(existingPreset, prepared);
    const offered = ["qualified", "cached", "turn-off", "off", "failed-download"].includes(
      scenario,
    );
    const enabled = scenario === "qualified" || scenario === "cached";
    expect(question !== undefined).toBe(offered);
    expect(question?.initialValue).toBe(offered ? scenario === "turn-off" : undefined);
    expect(
      confirm.mock.calls.filter(([input]) => input !== question).map(([input]) => input.message),
    ).not.toContainEqual(expect.stringContaining("speed-up"));
    if (question) {
      expect(question.checkbox?.label).toBe("Also add the speed-up model");
      expect(question.message).toContain(
        scenario === "cached" || scenario === "turn-off"
          ? "already downloaded"
          : "(1.65 GB download, uses up to 3 GiB more graphics card memory)",
      );
    }
    expect(preset.includes("spec-type = draft-dflash2")).toBe(enabled);
    expect(preset.includes("n-gpu-layers = all")).toBe(enabled);
    expect(preset).toContain(`ctx-size = ${scenario === "larger-context" ? 131072 : 65536}`);
    expect(preset.slice(preset.indexOf("[embeddinggemma"))).not.toContain("spec-draft");
    if (scenario === "turn-off") {
      expect(mocks.ensureModel).toHaveBeenCalledWith(
        expect.objectContaining({ source: LEGACY_LLAMA_CPP_EMBEDDING_MODEL.source }),
      );
    }
    if (scenario === "off" || scenario === "turn-off") {
      expect(
        mocks.ensureModel.mock.calls.some(
          ([input]) => input.download && input.source.includes("DFlash2"),
        ),
      ).toBe(false);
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
