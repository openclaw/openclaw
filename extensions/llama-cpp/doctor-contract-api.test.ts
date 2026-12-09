import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { expect, it, vi } from "vitest";
import { normalizeCompatibilityConfig } from "./doctor-contract-api.js";
import { LLAMA_SERVER_RELEASE, selectLlamaServerAsset } from "./src/llama-server-assets.js";

// mock-isolation: Resource ownership comes from the host; no real state is inspected or written.
vi.mock("openclaw/plugin-sdk/state-paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/state-paths")>()),
  resolveManagedResourceStateDir: () => path.resolve("/fixture/operator"),
}));

const root = path.resolve("/fixture/operator/tools/llama.cpp");
const asset = selectLlamaServerAsset();
const installation = `${process.platform}-${process.arch}`;
const oldCommand = path.join(root, "b10809", installation, asset.executable);
const currentCommand = path.join(root, LLAMA_SERVER_RELEASE, installation, asset.executable);
const legacyModel =
  "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf";
const config = (command: string): OpenClawConfig => ({
  memory: { search: { provider: "local", local: { modelPath: "/models/explicit.gguf" } } },
  models: {
    providers: {
      "llama-cpp": {
        baseUrl: "http://127.0.0.1:19432/v1",
        models: [],
        localService: {
          command,
          args: ["--models-preset", "/fixture/models.ini"],
          env: { FLAG: "1" },
        },
      },
    },
  },
});

it("keeps the installed 300M runtime when the legacy model is explicitly selected", () => {
  const cfg = config(oldCommand);
  cfg.memory = { search: { provider: "local", local: { modelPath: legacyModel } } };
  expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: cfg, changes: [] });
});

it.each([oldCommand, currentCommand, "/custom/llama-server"])(
  "preserves implicit embedding spaces independently of runtime ownership: %s",
  (command) => {
    const cfg = config(command);
    cfg.memory = { search: { provider: "local", query: { maxResults: 3 } } };
    cfg.agents = {
      entries: {
        custom: { memory: { search: { local: { modelPath: "/custom.gguf" } } } },
        blank: { memory: { search: { enabled: false, local: { modelPath: " " } } } },
      },
    };
    const result = normalizeCompatibilityConfig({ cfg });
    expect(result.config.models).toEqual(cfg.models);
    expect(result.config.memory?.search).toEqual({
      provider: "local",
      query: { maxResults: 3 },
      local: { modelPath: legacyModel },
    });
    expect(result.config.agents?.entries?.custom).toEqual(cfg.agents.entries?.custom);
    expect(result.config.agents?.entries?.blank?.memory?.search).toEqual({
      enabled: false,
      local: { modelPath: legacyModel },
    });
    expect(cfg.memory.search?.local?.modelPath).toBeUndefined();
    expect(normalizeCompatibilityConfig({ cfg: result.config })).toEqual({
      config: result.config,
      changes: [],
    });
  },
);

it("pins per-agent local fallback and blank overrides without replacing an explicit root", () => {
  const cfg = config(currentCommand);
  cfg.memory = { search: { provider: "openai", local: { modelPath: "/root.gguf" } } };
  cfg.agents = {
    entries: {
      inherited: { memory: { search: { provider: "local" } } },
      fallback: { memory: { search: { fallback: "local", local: { modelPath: "" } } } },
    },
  };
  const result = normalizeCompatibilityConfig({ cfg }).config;
  expect(result.memory).toEqual(cfg.memory);
  expect(result.agents?.entries?.inherited).toEqual(cfg.agents.entries?.inherited);
  expect(result.agents?.entries?.fallback?.memory?.search?.local?.modelPath).toBe(legacyModel);
});

/** The shared unload setting beside providers that set their own time, by provider id. */
function withIdleStop(times: Record<string, number>): OpenClawConfig {
  const cfg = config(currentCommand);
  const managed = cfg.models!.providers!["llama-cpp"]!;
  cfg.models = {
    localModels: { unloadAfterMs: { pluggedIn: 0, onBattery: 900_000 } },
    providers: Object.fromEntries(
      Object.entries(times).map(([id, idleStopMs]) => [
        id,
        {
          ...managed,
          localService: {
            ...managed.localService!,
            healthUrl: "http://127.0.0.1:19432/v1/models",
            readyTimeoutMs: 120_000,
            idleStopMs,
          },
        },
      ]),
    ),
  };
  return cfg;
}

it("removes the 10 minutes earlier setup wrote and keeps every other key", () => {
  const cfg = withIdleStop({ "llama-cpp": 600_000 });
  const before = structuredClone(cfg);
  const expected = structuredClone(cfg);
  delete expected.models!.providers!["llama-cpp"]!.localService!.idleStopMs;

  const result = normalizeCompatibilityConfig({ cfg });

  // models.localModels is left as it was, and nothing else sets a time for the router.
  expect(result).toEqual({
    config: expected,
    changes: [
      "Removed models.providers.llama-cpp.localService.idleStopMs: 600000, the 10 minutes that earlier llama.cpp setup wrote. models.localModels.unloadAfterMs now decides when the router unloads (default: never).",
    ],
  });
  expect(cfg).toEqual(before);
  // A second run finds nothing to remove.
  expect(normalizeCompatibilityConfig({ cfg: result.config })).toEqual({
    config: result.config,
    changes: [],
  });
});

it.each([300_000, 0, 1, 599_999, 600_001])(
  "keeps an unload time of %i, which is the user's own",
  (idleStopMs) => {
    const cfg = withIdleStop({ "llama-cpp": idleStopMs });
    expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: cfg, changes: [] });
  },
);

it("removes only the llama-cpp entry's 600000, not another provider's", () => {
  const cfg = withIdleStop({ "llama-cpp": 600_000, "llama-app": 600_000, lmstudio: 600_000 });
  const expected = structuredClone(cfg);
  delete expected.models!.providers!["llama-cpp"]!.localService!.idleStopMs;
  expect(normalizeCompatibilityConfig({ cfg }).config).toEqual(expected);
});

it("keeps another provider's 600000 when there is no llama-cpp entry", () => {
  const cfg = withIdleStop({ lmstudio: 600_000 });
  expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: cfg, changes: [] });
});

it("reports both repairs when one run pins the embedding model and removes the unload time", () => {
  const cfg = withIdleStop({ "llama-cpp": 600_000 });
  cfg.memory = { search: { provider: "local" } };
  const result = normalizeCompatibilityConfig({ cfg });
  expect(result.config.memory?.search?.local?.modelPath).toBe(legacyModel);
  expect(result.config.models?.providers?.["llama-cpp"]?.localService?.idleStopMs).toBeUndefined();
  expect(result.changes).toEqual([
    expect.stringContaining("Preserved existing local embedding spaces"),
    expect.stringContaining("Removed models.providers.llama-cpp.localService.idleStopMs"),
  ]);
});

it("does not infer a model for fresh, external or direct-model services", () => {
  const cfg = config(currentCommand);
  cfg.memory = { search: { provider: "local" } };
  for (const localService of [
    undefined,
    { command: "/custom/server", args: ["--model", "/custom.gguf"] },
  ]) {
    cfg.models!.providers!["llama-cpp"]!.localService = localService;
    expect(normalizeCompatibilityConfig({ cfg })).toEqual({ config: cfg, changes: [] });
  }
  expect(normalizeCompatibilityConfig({ cfg: { memory: cfg.memory } }).changes).toEqual([]);
});
