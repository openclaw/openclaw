import fs from "node:fs/promises";
import path from "node:path";
import { WizardCancelledError } from "openclaw/plugin-sdk/setup";
import { expect, it, vi } from "vitest";
import { buildLlamaServerPreset } from "./llama-server-preset.js";
import { LLAMA_CPP_MODEL_RECIPES, resolveLlamaCppCatalogArtifact } from "./model-catalog.js";
import { authContext, GIB, mocks, tempRoot } from "./setup.test-support.js";

const { runLlamaCppSetup } = await import("./setup.js");
const draft = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.draft!;

it.each([
  "qualified",
  "first-setup",
  "cached",
  "kept-on",
  "moved-gpu",
  "off",
  "low-memory",
  "low-disk",
  "other-gpu",
  "other-target",
  "larger-context",
  "declined",
  "failed-download",
  "failed-runtime",
  "failed-fallback",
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
            name:
              scenario === "other-gpu" || scenario === "moved-gpu" ? "Other GPU" : "NVIDIA L40S",
            totalMemoryBytes: 48 * GIB,
            availableMemoryBytes: scenario === "kept-on" ? 2 * GIB : 44 * GIB,
            driverVersion: "580.65",
            computeCapability: 8.9,
          },
        ],
      },
    });
    const ctx = authContext(scenario !== "declined");
    const confirm = vi.mocked(ctx.prompter.confirm);
    const select = vi.fn(async (_input: unknown) => (scenario === "off" ? "off" : "on"));
    ctx.prompter.select = select as typeof ctx.prompter.select;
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
    const wasOn = ["kept-on", "moved-gpu"].includes(scenario);
    if (wasOn) {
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
    if (scenario === "kept-on" || scenario === "failed-fallback") {
      ctx.config.models!.providers!["llama-cpp"]!.localService!.env = { LLAMA_ARG_DEVICE: "CUDA0" };
    }
    if (scenario === "failed-runtime" || scenario === "failed-fallback") {
      mocks.ensureServerInstalled.mockImplementation(async ({ asset, localService }) => {
        if (asset.backend === "cuda") {
          throw new Error("missing libcuda.so.1");
        }
        if (localService.env?.LLAMA_ARG_DEVICE === "CUDA0") {
          throw new Error("invalid device: CUDA0");
        }
        return { command: path.join(tempRoot, "llama-server"), asset };
      });
    }
    mocks.ensureModel.mockImplementation(async ({ source, download }) => {
      const companion = source.includes("DFlash2");
      if (companion && download && scenario === "failed-download") {
        throw new Error("checksum mismatch");
      }
      if (!download && !(companion && (scenario === "cached" || wasOn))) {
        throw new Error("not cached");
      }
      return path.join(
        tempRoot,
        resolveLlamaCppCatalogArtifact(source)?.fileName ?? "embedding.gguf",
      );
    });
    const setup = runLlamaCppSetup(ctx);
    if (scenario === "declined") {
      await expect(setup).rejects.toThrow(WizardCancelledError);
      expect(mocks.ensureModel.mock.calls.some(([input]) => input.download)).toBe(false);
      return;
    }
    if (scenario === "failed-fallback") {
      await expect(setup).rejects.toThrow("invalid device: CUDA0");
      expect(mocks.ensureServerInstalled.mock.calls.map(([input]) => input.asset.backend)).toEqual([
        "cuda",
        "cpu",
      ]);
      expect(mocks.prepareServer).not.toHaveBeenCalled();
      return;
    }
    const result = await setup;
    const question = select.mock.calls[0]?.[0] as
      | {
          message: string;
          options: { value: string; label: string }[];
          initialValue: string;
        }
      | undefined;
    const enabled = ["qualified", "cached", "kept-on"].includes(scenario);
    if (scenario === "kept-on") {
      expect(mocks.ensureServerInstalled).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          asset: expect.objectContaining({ backend: "cuda" }),
          localService: expect.objectContaining({ env: { LLAMA_ARG_DEVICE: "CUDA0" } }),
        }),
      );
    }
    if (scenario.startsWith("failed-")) {
      expect(mocks.ensureServerInstalled.mock.calls.map(([input]) => input.asset.backend)).toEqual([
        "cuda",
        "cpu",
      ]);
    }
    expect(mocks.prepareServer.mock.calls.at(-1)![0].asset.backend).toBe(enabled ? "cuda" : "cpu");
    if (scenario === "first-setup") {
      expect(question).toBeUndefined();
      return;
    }
    expect(result.defaultModel).toBe(`llama-cpp/${model.id}`);
    const prepared = mocks.prepareServer.mock.calls.at(-1)![0];
    const preset = buildLlamaServerPreset(existingPreset, prepared);
    const offered = [
      "qualified",
      "cached",
      "kept-on",
      "off",
      "failed-download",
      "failed-runtime",
    ].includes(scenario);
    expect(question !== undefined).toBe(offered);
    expect(question?.initialValue).toBe(offered ? (wasOn ? "on" : "off") : undefined);
    expect(
      vi.mocked(ctx.prompter.note).mock.calls.some(([text]) => text.includes("speed-up")),
    ).toBe(["moved-gpu", "failed-download", "failed-runtime"].includes(scenario));
    expect(confirm.mock.calls.map(([input]) => input.message)).not.toContainEqual(
      expect.stringContaining("speed-up"),
    );
    if (question) {
      expect(question.message).toContain(
        `The speed-up model is ${wasOn ? "on" : "off"}. With it, Muse Glimmer 30B (Q4_K_M) replies faster and runs on the NVIDIA graphics card instead of the CPU (${scenario === "cached" || wasOn ? "0.81" : "2.46"} GB download, uses up to 23 GiB graphics card memory).`,
      );
      expect(question.options).toEqual(
        wasOn
          ? [
              { value: "on", label: "Keep it on" },
              { value: "off", label: "Turn it off" },
            ]
          : [
              { value: "off", label: "Leave it off" },
              { value: "on", label: "Turn it on" },
            ],
      );
    }
    expect(preset.includes("spec-type = draft-dflash2")).toBe(enabled);
    expect(preset.includes("n-gpu-layers = all")).toBe(enabled);
    expect(preset).toContain(`ctx-size = ${scenario === "larger-context" ? 131072 : 65536}`);
    expect(preset.slice(preset.indexOf("[embeddinggemma"))).not.toContain("spec-draft");
    if (scenario === "off") {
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
    if (scenario.startsWith("failed-")) {
      expect(ctx.prompter.note).toHaveBeenCalledWith(
        expect.stringContaining("(Q4_K_M) runs without it on the CPU."),
        expect.any(String),
      );
    }
  },
);

it("turns the speed-up on and off in the activated preset without losing the user's edits", async () => {
  const actual = await vi.importActual<typeof import("./managed-server.js")>("./managed-server.js");
  mocks.prepareServer.mockImplementation(actual.prepareManagedLlamaServer);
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
          name: "NVIDIA L40S",
          totalMemoryBytes: 48 * GIB,
          availableMemoryBytes: 44 * GIB,
          driverVersion: "580.65",
          computeCapability: 8.9,
        },
      ],
    },
  });
  mocks.ensureModel.mockImplementation(async ({ source }) =>
    path.join(tempRoot, resolveLlamaCppCatalogArtifact(source)?.fileName ?? "embedding.gguf"),
  );
  const model = LLAMA_CPP_MODEL_RECIPES.find((recipe) => recipe.draft)!.model;
  const ctx = authContext(true);
  const provider = ctx.config.models!.providers!["llama-cpp"]!;
  provider.models = [model];
  const initial = path.join(tempRoot, "models.ini");
  await fs.writeFile(initial, `version = 1\n\n[${model.id}]\nmodel = /old/muse.gguf\n`);
  provider.localService = { command: "/test/llama-server", args: ["--models-preset", initial] };
  let presetPath = initial;
  const activate = async (speedUp: boolean) => {
    ctx.prompter.select = vi.fn(async () => (speedUp ? "on" : "off")) as typeof ctx.prompter.select;
    const result = await runLlamaCppSetup(ctx);
    provider.localService = result.configPatch!.models!.providers!["llama-cpp"]!.localService;
    const args = provider.localService!.args!;
    presetPath = args[args.indexOf("--models-preset") + 1]!;
    return await fs.readFile(presetPath, "utf8");
  };
  const managed =
    /^(?:; OpenClaw managed draft companion.*|spec-[a-z-]+ = .*|n-gpu-layers = all)$/mu;

  expect(await activate(true)).toMatch(managed);
  await fs.appendFile(presetPath, "threads = 8\n");
  const off = await activate(false);
  expect(off).toContain("threads = 8\n");
  expect(off).not.toMatch(managed);

  const on = await activate(true);
  expect(on).toContain("threads = 8\n");
  expect(on).toContain("spec-type = draft-dflash2\n");
  await fs.writeFile(
    presetPath,
    on.replace("n-gpu-layers = all\n", "n-gpu-layers = all ; keep it on the GPU\n"),
  );
  const kept = await activate(false);
  expect(kept).toContain("threads = 8\n");
  expect(kept).toContain("n-gpu-layers = all ; keep it on the GPU\n");
  expect(kept).not.toMatch(managed);
});
