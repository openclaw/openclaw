import fs from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createCliTtyMock } from "../cli/test-runtime-capture.js";
import { applyUnsetPathsForWrite } from "../config/config-path-mutation.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runInitialConfigWriteHealth } from "../flows/doctor-health-contribution-runners.config.js";
import { prepareDoctorContext } from "./doctor-config-flow.test-support.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import { createDoctorPrompter, type DoctorOptions } from "./doctor-prompter.js";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("@clack/prompts", async (load) => ({
  ...(await load<typeof import("@clack/prompts")>()),
  confirm,
}));
function makePrompter(options: DoctorOptions, tty: boolean) {
  const mock = createCliTtyMock([process.stdin]);
  mock.set(tty);
  try {
    return createDoctorPrompter({
      options,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    });
  } finally {
    mock.restore();
  }
}

afterEach(() => {
  confirm.mockReset();
  vi.unstubAllEnvs();
});
const row = (id: string, maxTokens = 1_048_576) => ({
  id,
  name: id,
  contextWindow: 1_048_576,
  maxTokens,
  input: ["text" as const],
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  params: { temperature: 0.2, num_ctx: 262_144 },
});
const flash = row("deepseek-v4.1-flash:cloud");
const provider = {
  api: "ollama" as const,
  baseUrl: "http://127.0.0.1:11434",
  models: [
    flash,
    row("deepseek-v4-pro:cloud"),
    row("qwen3:8b"),
    row("kimi-k3:cloud"),
    row("other:cloud", 2_048),
    { ...row("native:cloud"), params: { num_ctx: 131_072, num_predict: -1 } },
    { ...row("compatible:cloud"), api: "openai-completions" as const },
    { ...row("other-endpoint:cloud"), baseUrl: "https://other.example" },
  ],
};
const direct = {
  api: "ollama" as const,
  baseUrl: "https://ollama.com",
  models: [row("deepseek-v4-pro"), row("kimi-k2.6")],
};
const config = {
  agents: { defaults: { model: "ollama/deepseek-v4.1-flash:cloud" } },
  gateway: { mode: "local" },
  models: { providers: { ollama: provider, "ollama-cloud": direct } },
} satisfies OpenClawConfig;

it("removes only the individually confirmed Ollama Cloud output cap from saved config", () =>
  withDoctorConfigPreflightHome(async (home) => {
    const configPath = await writeOpenClawConfig(home, config);
    const prompts: string[] = [];
    confirm.mockImplementation(({ message, initialValue }) => {
      if (!message.includes("maxTokens")) {
        return false;
      }
      prompts.push(message);
      expect(initialValue).toBe(false);
      return message.includes("deepseek-v4.1-flash:cloud");
    });
    const options = { repair: true };
    await using ctx = await prepareDoctorContext(configPath, {
      options,
      prompter: makePrompter(options, true),
    });
    expect(prompts).toEqual([
      expect.stringContaining("models.providers.ollama.models[0].maxTokens"),
      expect.stringContaining("models.providers.ollama.models[1].maxTokens"),
      expect.stringContaining("models.providers.ollama-cloud.models[0].maxTokens"),
    ]);
    expect(prompts[1]).toContain("ollama/deepseek-v4-pro:cloud");
    await runInitialConfigWriteHealth(ctx);
    const { maxTokens: _removed, ...first } = flash;
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(saved.models.providers).toEqual({
      ollama: { ...provider, models: [first, ...provider.models.slice(1)] },
      "ollama-cloud": direct,
    });
  }));

it.each([{ maxTokens: 2048 }, { params: { num_predict: -1 } }])(
  "does not offer materialized caps or routes with a provider override (%o)",
  async (override) => {
    const cfg: OpenClawConfig = {
      models: {
        providers: {
          ollama: { ...provider, models: [flash] },
          "ollama-cloud": { ...direct, ...override },
        },
      },
    };
    const authored = applyUnsetPathsForWrite(cfg, [
      ["models", "providers", "ollama", "models", "0", "maxTokens"],
    ]);
    const { offerOllamaCloudOutputCapRepair } = await import("./doctor-ollama-output-caps.js");
    const result = await offerOllamaCloudOutputCapRepair({
      config: cfg,
      authored,
      cloudCatalog: { baseUrl: direct.baseUrl, api: direct.api, models: [] },
      prompter: makePrompter({ repair: true }, true),
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(result.config).toBe(cfg);
  },
);

it.each([
  ["--yes", { yes: true }, true],
  ["--fix --non-interactive", { repair: true, nonInteractive: true }, true],
  ["--fix without a terminal", { repair: true }, false],
  ["interactive update", { repair: true }, true],
] as const)("never prompts or changes a saved cap during %s", async (mode, options, tty) => {
  if (mode === "interactive update") {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  }
  const { offerOllamaCloudOutputCapRepair } = await import("./doctor-ollama-output-caps.js");
  const result = await offerOllamaCloudOutputCapRepair({
    config,
    authored: config,
    cloudCatalog: { baseUrl: direct.baseUrl, api: direct.api, models: [] },
    prompter: makePrompter(options, tty),
  });
  expect(result.config).toBe(config);
  expect(confirm).not.toHaveBeenCalled();
});
