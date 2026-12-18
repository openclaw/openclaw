import { beforeEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import { promptAndConfigureOpenAICompatibleSelfHostedProviderAuth as configure } from "./provider-self-hosted-setup.js";

const { fetchWithSsrFGuardMock, upsertAuthProfileWithLockOrThrow } = vi.hoisted(() => ({
  fetchWithSsrFGuardMock: vi.fn(),
  upsertAuthProfileWithLockOrThrow: vi.fn(async () => undefined),
}));

vi.mock("../infra/net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

vi.mock("../agents/auth-profiles/upsert-with-lock.js", () => ({
  upsertAuthProfileWithLockOrThrow,
}));

beforeEach(() => vi.clearAllMocks());

const fixtureProvider = {
  providerId: "fixture",
  providerLabel: "Fixture",
  defaultBaseUrl: "http://127.0.0.1:8000/v1",
  defaultApiKeyEnvVar: "FIXTURE_API_KEY",
  modelPlaceholder: "org/example",
};

function prompts(...answers: string[]) {
  const prompter = createWizardPrompter();
  for (const answer of answers) {
    vi.mocked(prompter.text).mockResolvedValueOnce(answer);
  }
  return prompter;
}

it("returns normalized interactive setup results", async () => {
  const cfg = {
    agents: { defaults: { model: "existing/model" } },
    models: {
      mode: "replace",
      providers: { existing: { baseUrl: "https://existing.example.invalid/v1", models: [] } },
    },
  } satisfies OpenClawConfig;

  const prompter = prompts(
    " https://fixture.example.invalid/v1/// ",
    " synthetic-setup-key ",
    " org/demo-model ",
  );
  const result = await configure({
    ...fixtureProvider,
    cfg,
    prompter,
    input: ["text", "image"],
    reasoning: true,
    contextWindow: 8192,
    maxTokens: 1024,
  });

  expect(result).toEqual({
    profiles: [
      {
        profileId: "fixture:default",
        credential: { type: "api_key", provider: "fixture", key: "synthetic-setup-key" },
      },
    ],
    configPatch: {
      ...cfg,
      models: {
        ...cfg.models,
        providers: {
          ...cfg.models.providers,
          fixture: {
            baseUrl: "https://fixture.example.invalid/v1",
            api: "openai-completions",
            apiKey: "FIXTURE_API_KEY",
            models: [
              {
                id: "org/demo-model",
                name: "org/demo-model",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 1024,
              },
            ],
          },
        },
      },
    },
    defaultModel: "fixture/org/demo-model",
  });
  const calls = vi.mocked(prompter.text).mock.calls;
  expect(calls).toHaveLength(3);
  expect(calls[1]?.[0]).toMatchObject({
    placeholder: "sk-... (or any non-empty string)",
    sensitive: true,
  });
  expect(calls[2]?.[0].placeholder).toBe("org/example");
  for (const [prompt] of calls.slice(1)) {
    expect(prompt.validate?.(" ")).toBe("Required");
    expect(prompt.validate?.(" value ")).toBeUndefined();
  }
  expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});

it("uses model defaults for a new deployment but preserves a saved opt-out", async () => {
  const modelId = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
  const defaults = {
    reasoning: true,
    input: ["text", "image"],
    compat: { defaultThinkingLevel: "high" },
    thinkingLevelMap: { low: "low", max: "max" },
  } as const;
  const setup = (cfg: OpenClawConfig) =>
    configure({
      ...fixtureProvider,
      cfg,
      prompter: prompts("", "key", modelId),
    });
  fetchWithSsrFGuardMock.mockRejectedValueOnce(new Error("Server offline"));
  const first = await setup({});
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
  expect(first.configPatch?.models?.providers?.fixture?.models?.[0]).toMatchObject(defaults);
  const saved = buildCatalogModel(modelId, { reasoning: false, input: ["text"] });
  const again = await setup({
    models: {
      providers: {
        fixture: {
          baseUrl: fixtureProvider.defaultBaseUrl,
          models: [saved],
        },
      },
    },
  });
  expect(again.configPatch?.models?.providers?.fixture?.models).toEqual([saved]);
  const enabled = buildCatalogModel(modelId, {
    reasoning: true,
    maxTokens: 4096,
    compat: { defaultThinkingLevel: "low" },
    thinkingLevelMap: { max: null },
  });
  const updated = await setup({
    models: {
      providers: {
        fixture: {
          baseUrl: fixtureProvider.defaultBaseUrl,
          models: [enabled],
        },
      },
    },
  });
  expect(updated.configPatch?.models?.providers?.fixture?.models).toMatchObject([
    {
      ...enabled,
      compat: { defaultThinkingLevel: "low" },
      thinkingLevelMap: { low: "low", max: null },
    },
  ]);
});

it.each(["vllm", "sglang"])(
  "keeps saved %s limits through interactive setup",
  async (providerId) => {
    const model = buildCatalogModel("served-model", { contextWindow: 200_000, maxTokens: 8192 });
    const other = buildCatalogModel("other-model");
    const provider = {
      baseUrl: fixtureProvider.defaultBaseUrl,
      maxTokens: 4096,
      timeoutSeconds: 1234,
      headers: { "X-Test-Header": "saved" },
      models: [model, other],
    };
    const result = await configure({
      ...fixtureProvider,
      providerId,
      cfg: { models: { providers: { [providerId]: provider } } },
      prompter: prompts("", "key", model.id),
    });

    expect(result.configPatch?.models?.providers?.[providerId]).toEqual({
      ...provider,
      api: "openai-completions",
      apiKey: fixtureProvider.defaultApiKeyEnvVar,
    });
  },
);

it.each([
  [undefined, "http://127.0.0.1:8000/v1"],
  ["http://gpu-box:8000/v1/", "http://gpu-box:8000/v1"],
])("blank input falls back to stored URL %s or default", async (initialValue, baseUrl) => {
  const cfg: OpenClawConfig = initialValue
    ? { models: { providers: { fixture: { baseUrl: initialValue, models: [] } } } }
    : {};
  const prompter = prompts(" ", "key", "model");
  const result = await configure({ ...fixtureProvider, cfg, prompter });

  expect(vi.mocked(prompter.text).mock.calls[0]?.[0]).toMatchObject({
    initialValue,
    placeholder: "http://127.0.0.1:8000/v1",
  });
  expect(result.configPatch?.models?.providers?.fixture?.baseUrl).toBe(baseUrl);
});

it.each([
  { modelId: "deepseek-v4-flash", reasoning: undefined, expected: true },
  { modelId: "nemotron-3-super", reasoning: undefined, expected: true },
  { modelId: "Qwen/Qwen2.5-7B-Instruct", reasoning: undefined, expected: false },
  { modelId: "deepseek-v4-flash", reasoning: false, expected: false },
])("sets interactive $modelId reasoning to $expected (override: $reasoning)", async (params) => {
  const result = await configure({
    ...fixtureProvider,
    cfg: {},
    prompter: prompts("", "key", params.modelId),
    reasoning: params.reasoning,
  });
  expect(result.configPatch?.models?.providers?.fixture?.models?.[0]?.reasoning).toBe(
    params.expected,
  );
  expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
});
