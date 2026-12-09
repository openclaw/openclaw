import { beforeEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import { applyProviderAuthConfigPatchWithNormalization as applyPatch } from "./provider-auth-choice-helpers.js";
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

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithSsrFGuardMock.mockReset();
  fetchWithSsrFGuardMock.mockRejectedValue(new Error("offline"));
});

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
    placeholder: "Leave blank if the server does not require a key",
    sensitive: true,
  });
  // A keyless server answers the API key prompt with an empty value.
  expect(calls[1]?.[0].validate).toBeUndefined();
  expect(calls[2]?.[0].placeholder).toBe("org/example");
  expect(calls[2]?.[0].validate?.(" ")).toBe("Required");
  expect(calls[2]?.[0].validate?.(" value ")).toBeUndefined();
  expect(upsertAuthProfileWithLockOrThrow).not.toHaveBeenCalled();
  expect(vi.mocked(prompter.select)).not.toHaveBeenCalled();
  expect(fetchWithSsrFGuardMock.mock.calls[0]?.[0].url).toBe(
    "https://fixture.example.invalid/v1/models",
  );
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
  const prompter = prompts("", "key", params.modelId);
  const result = await configure({
    ...fixtureProvider,
    cfg: {},
    prompter,
    reasoning: params.reasoning,
  });
  expect(result.configPatch?.models?.providers?.fixture?.models?.[0]?.reasoning).toBe(
    params.expected,
  );
  expect(vi.mocked(prompter.select)).not.toHaveBeenCalled();
});

const guarded = (response: Response) => ({
  response,
  finalUrl: "http://127.0.0.1:8000",
  release: vi.fn(async () => undefined),
});

function discoveryPrompter(selectValue: string, ...texts: string[]) {
  const prompter = createWizardPrompter(undefined, { selectValues: [selectValue] });
  for (const text of texts) {
    vi.mocked(prompter.text).mockResolvedValueOnce(text);
  }
  return prompter;
}

it("offers discovered model ids as a select", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(
      Response.json({
        object: "list",
        data: [{ id: "qwen" }, { id: "qwen" }, { id: "llama" }, { object: "model" }],
      }),
    ),
  );
  const prompter = discoveryPrompter("llama", "http://sparky.example.invalid:8000/v1", "key");
  const result = await configure({ ...fixtureProvider, cfg: {}, prompter });

  expect(vi.mocked(prompter.select)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(prompter.select).mock.calls[0]?.[0]).toMatchObject({
    message: "Fixture model",
    options: [
      { value: "llama", label: "llama" },
      { value: "qwen", label: "qwen" },
      { value: "", label: "Enter a model ID manually" },
    ],
  });
  expect(vi.mocked(prompter.text)).toHaveBeenCalledTimes(2);
  expect(result.defaultModel).toBe("fixture/llama");
  const request = fetchWithSsrFGuardMock.mock.calls[0]?.[0];
  expect(request.url).toBe("http://sparky.example.invalid:8000/v1/models");
  expect(new Headers(request.init?.headers).get("Authorization")).toBe("Bearer key");
});

it("offers only discovered rows the shared projection admits as chat", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(
      Response.json({
        object: "list",
        data: [
          { id: "vectors", type: "embedding" },
          { id: "vendor-embed-small" },
          { id: "qwen", type: "chat" },
        ],
      }),
    ),
  );
  const prompter = discoveryPrompter("qwen", "http://h.invalid/v1", "key");
  const result = await configure({ ...fixtureProvider, cfg: {}, prompter });

  expect(vi.mocked(prompter.select).mock.calls[0]?.[0]).toMatchObject({
    options: [
      { value: "qwen", label: "qwen" },
      { value: "", label: "Enter a model ID manually" },
    ],
  });
  expect(result.defaultModel).toBe("fixture/qwen");
});

it("falls back to manual entry when no discovered row is likely chat", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(
      Response.json({
        object: "list",
        data: [{ id: "vectors", type: "embedding" }],
      }),
    ),
  );
  const prompter = prompts("http://h.invalid/v1", "key", "org/manual");
  const result = await configure({ ...fixtureProvider, cfg: {}, prompter });

  expect(vi.mocked(prompter.select)).not.toHaveBeenCalled();
  expect(result.defaultModel).toBe("fixture/org/manual");
});

it("ignores another endpoint's saved chat verdicts when offering discovered ids", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(Response.json({ object: "list", data: [{ id: "qwen" }] })),
  );
  const cfg = {
    models: {
      providers: {
        fixture: {
          baseUrl: "http://old.invalid/v1",
          models: [buildCatalogModel("qwen", { inference: { chat: false } })],
        },
      },
    },
  } satisfies OpenClawConfig;
  const prompter = discoveryPrompter("qwen", "http://sparky.example.invalid:8000/v1", "key");
  const result = await configure({ ...fixtureProvider, cfg, prompter });

  expect(vi.mocked(prompter.select).mock.calls[0]?.[0]).toMatchObject({
    options: [
      { value: "qwen", label: "qwen" },
      { value: "", label: "Enter a model ID manually" },
    ],
  });
  expect(result.defaultModel).toBe("fixture/qwen");
});

it("keeps the saved endpoint's chat verdicts when reconfigured in place", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(Response.json({ object: "list", data: [{ id: "qwen" }] })),
  );
  const cfg = {
    models: {
      providers: {
        fixture: {
          baseUrl: fixtureProvider.defaultBaseUrl,
          models: [buildCatalogModel("qwen", { inference: { chat: false } })],
        },
      },
    },
  } satisfies OpenClawConfig;
  const prompter = prompts(fixtureProvider.defaultBaseUrl, "key", "qwen");
  const result = await configure({ ...fixtureProvider, cfg, prompter });

  expect(vi.mocked(prompter.select)).not.toHaveBeenCalled();
  expect(result.defaultModel).toBe("fixture/qwen");
});

it("manual choice falls back to the text prompt", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(Response.json({ object: "list", data: [{ id: "qwen" }] })),
  );
  const prompter = discoveryPrompter("", "http://h.invalid/v1", "key", "org/manual");
  const result = await configure({ ...fixtureProvider, cfg: {}, prompter });

  expect(vi.mocked(prompter.select)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(prompter.text)).toHaveBeenCalledTimes(3);
  expect(result.defaultModel).toBe("fixture/org/manual");
});

it("empty model list falls back to the text prompt", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(guarded(Response.json({ data: [] })));
  const prompter = prompts("http://h.invalid/v1", "key", "org/manual");
  await configure({ ...fixtureProvider, cfg: {}, prompter });

  expect(vi.mocked(prompter.select)).not.toHaveBeenCalled();
  expect(vi.mocked(prompter.text)).toHaveBeenCalledTimes(3);
});

it("blank API key configures a keyless endpoint without a credential", async () => {
  fetchWithSsrFGuardMock.mockResolvedValueOnce(
    guarded(Response.json({ object: "list", data: [{ id: "qwen" }] })),
  );
  const cfg = {
    models: {
      providers: {
        fixture: { baseUrl: "http://old.invalid/v1", apiKey: "FIXTURE_API_KEY", models: [] },
      },
    },
  } satisfies OpenClawConfig;
  const prompter = discoveryPrompter("qwen", "http://sparky.example.invalid:8000/v1", " ");
  const result = await configure({ ...fixtureProvider, cfg, prompter });

  expect(result.profiles).toEqual([]);
  expect(result.defaultModel).toBe("fixture/qwen");
  // Applied the way the Gateway applies auth results, the stale key reference is removed.
  const provider = applyPatch(cfg, result.configPatch).models?.providers?.fixture;
  expect(provider).toMatchObject({
    baseUrl: "http://sparky.example.invalid:8000/v1",
    auth: "none",
  });
  expect(provider).not.toHaveProperty("apiKey");
  const request = fetchWithSsrFGuardMock.mock.calls[0]?.[0];
  expect(new Headers(request.init?.headers).has("Authorization")).toBe(false);
});

it("an API key replaces a previous keyless mode", async () => {
  const cfg = {
    models: {
      providers: { fixture: { baseUrl: "http://h.invalid/v1", auth: "none", models: [] } },
    },
  } satisfies OpenClawConfig;
  const result = await configure({
    ...fixtureProvider,
    cfg,
    prompter: prompts("http://h.invalid/v1", "key", "org/model"),
  });

  expect(result.profiles).toHaveLength(1);
  const provider = applyPatch(cfg, result.configPatch).models?.providers?.fixture;
  expect(provider).toMatchObject({ apiKey: "FIXTURE_API_KEY" });
  expect(provider).not.toHaveProperty("auth");
});
