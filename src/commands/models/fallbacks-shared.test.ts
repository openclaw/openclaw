import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerModelsCli } from "../../cli/models-cli.js";
import type { OpenClawConfig, TransformConfigFileParams } from "../../config/config.js";
import { defaultRuntime } from "../../runtime.js";
import { runRegisteredCli } from "../../test-utils/command-runner.js";

const mocks = vi.hoisted(() => ({
  config: undefined as OpenClawConfig | undefined,
  readRuntimeConfig: vi.fn(),
}));
// mock-isolation: CLI fallback cases supply their own config without reading operator state.
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  captureRuntimeConfigAsyncReader: () => mocks.readRuntimeConfig,
  transformConfigFile: async ({ transform }: TransformConfigFileParams<unknown>) => {
    const current = structuredClone(mocks.config ?? {});
    const snapshot = {
      valid: true as const,
      path: "/tmp/openclaw.json",
      hash: "snapshot-hash",
      parsed: current,
      sourceConfig: current,
      config: current,
      runtimeConfig: current,
    };
    const { nextConfig, result } = await transform(current, { snapshot }, {});
    mocks.config = nextConfig;
    return { nextConfig, result };
  },
}));
// mock-isolation: Observe fallback routing without loading external provider plugin manifests.
vi.mock("./model-selection.runtime.js", () => ({
  withModelCommandProviderRuntime: (
    _params: unknown,
    run: (providerRegistryAvailable: boolean) => unknown,
  ) => run(true),
}));

describe.each([
  ["fallbacks", "Fallbacks", "model", "anthropic/claude-sonnet-4-6"],
  ["image-fallbacks", "Image fallbacks", "imageModel", "openai/gpt-image-1"],
])("models %s list", (name, label, key, defaultModel) => {
  const run = (...args: string[]) =>
    runRegisteredCli({ register: registerModelsCli, argv: ["models", ...args] });
  const list = (...flags: string[]) => run(name, "list", ...flags);
  const setFallback = (model: string) => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { [key]: { fallbacks: [model] } } },
    };
    mocks.config = cfg;
    mocks.readRuntimeConfig.mockResolvedValue(cfg);
  };
  const currentFallbacks = () => {
    const configured = mocks.config?.agents?.defaults?.[key as "model"];
    return Array.isArray(configured) ? configured : (configured?.fallbacks ?? []);
  };
  beforeEach(() => {
    mocks.readRuntimeConfig.mockReset();
    setFallback(defaultModel);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeStdout").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["--json", name, "list"],
    [name, "list", "--json"],
  ])("writes JSON for %s %s %s", async (...args) => {
    await run(...args);

    expect(vi.mocked(defaultRuntime.writeJson).mock.calls.map(([value]) => value)).toEqual([
      { fallbacks: [defaultModel] },
    ]);
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("writes populated plain output directly to stdout", async () => {
    await list("--plain");

    expect(defaultRuntime.writeStdout).toHaveBeenCalledExactlyOnceWith(defaultModel);
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it.each([{ flags: [] }, { flags: ["--plain"] }])(
    "escapes control characters in text output (%j)",
    async ({ flags }) => {
      const model = "openai/café\u001b[2J\nforged";
      setFallback(model);
      await list(...flags);
      const output = [
        ...vi.mocked(defaultRuntime.log).mock.calls,
        ...vi.mocked(defaultRuntime.writeStdout).mock.calls,
      ]
        .flat()
        .join("\n");
      expect(output).toContain("openai/café\\nforged");
      expect(output).not.toContain("\u001b");
      await list("--json");
      expect(defaultRuntime.writeJson).toHaveBeenCalledExactlyOnceWith({ fallbacks: [model] }, 2);
    },
  );

  it.each([false, true])("preserves human output (empty: %s)", async (empty) => {
    if (empty) {
      mocks.config = {};
      mocks.readRuntimeConfig.mockResolvedValue({});
    }
    await list();

    expect(vi.mocked(defaultRuntime.log).mock.calls).toEqual([
      [`${label} (${empty ? 0 : 1}):`],
      [empty ? "- none" : `- ${defaultModel}`],
    ]);
  });
});

describe.each([
  ["fallbacks", "model", "anthropic/claude-sonnet-4-6", "openai/gpt-5.4"],
  ["image-fallbacks", "imageModel", "openai/gpt-image-1", "openai/gpt-image-2"],
])("models %s writes", (name, key, initialModel, addedModel) => {
  const run = (...args: string[]) =>
    runRegisteredCli({ register: registerModelsCli, argv: ["models", ...args] });
  const seed = (models: string[]) => {
    const cfg: OpenClawConfig = {
      agents: { defaults: { [key]: { fallbacks: models } } },
    };
    mocks.config = cfg;
    mocks.readRuntimeConfig.mockResolvedValue(cfg);
  };
  const currentFallbacks = () => {
    const configured = mocks.config?.agents?.defaults?.[key as "model"];
    return Array.isArray(configured) ? configured : (configured?.fallbacks ?? []);
  };
  const jsonPayloads = () => vi.mocked(defaultRuntime.writeJson).mock.calls.map(([v]) => v);

  beforeEach(() => {
    seed([initialModel]);
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeStdout").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    [name, "add", addedModel, "--json"],
    ["--json", name, "add", addedModel],
    [name, "remove", initialModel, "--json"],
    [name, "clear", "--json"],
  ] as const)("writes one JSON result and persists for %s %s %s", async (...args) => {
    const flat = args.flat();
    await run(...flat);
    const payloads = jsonPayloads();
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({ ok: true, fallbacks: currentFallbacks() });
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("reads parent models --json on fallback mutations", async () => {
    await run("--json", name, "add", addedModel);
    expect(currentFallbacks()).toEqual([initialModel, addedModel]);
    await run("--json", name, "remove", initialModel);
    expect(currentFallbacks()).toEqual([addedModel]);
    await run("--json", name, "clear");
    expect(currentFallbacks()).toEqual([]);
    expect(jsonPayloads()).toEqual([
      { ok: true, fallbacks: [initialModel, addedModel] },
      { ok: true, fallbacks: [addedModel] },
      { ok: true, fallbacks: [] },
    ]);
    expect(defaultRuntime.log).not.toHaveBeenCalled();
  });

  it("keeps plain confirmation output and text error contract without --json", async () => {
    await run(name, "add", addedModel);
    expect(currentFallbacks()).toEqual([initialModel, addedModel]);
    const logs = vi.mocked(defaultRuntime.log).mock.calls.map(([line]) => String(line));
    expect(logs.at(-1)).toBe(
      `${name === "fallbacks" ? "Fallbacks" : "Image fallbacks"}: ${initialModel}, ${addedModel}`,
    );
    expect(logs.some((line) => line.startsWith("Updated config:"))).toBe(true);
    await expect(run(name, "remove", "missing/model")).rejects.toMatchObject({ code: 1 });
    expect(currentFallbacks()).toEqual([initialModel, addedModel]);
  });
});
