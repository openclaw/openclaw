import type { ProviderCatalogContext } from "openclaw/plugin-sdk/plugin-entry";
import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import plugin from "./index.js";

// Scaleway's live /v1/models listing serves OpenAI-style rows with no capability
// fields, so chat admission rides the core non-text ID heuristics. The rows below
// mirror a real account listing (verified against https://api.scaleway.ai/v1/models):
// the twelve chat models, each matching a static catalog row, plus live-only
// embedding, OCR, and speech rows that carry no static rows.
const scalewayAccountModels = {
  object: "list",
  data: [
    { id: "llama-3.3-70b-instruct", object: "model", owned_by: "meta" },
    { id: "bge-multilingual-gemma2", object: "model", owned_by: "baai" },
    { id: "qwen3-235b-a22b-instruct-2507", object: "model", owned_by: "qwen" },
    { id: "mistral-small-3.2-24b-instruct-2506", object: "model", owned_by: "mistral" },
    { id: "gpt-oss-120b", object: "model", owned_by: "openai" },
    { id: "whisper-large-v3", object: "model", owned_by: "openai" },
    { id: "qwen3-embedding-8b", object: "model", owned_by: "qwen" },
    { id: "qwen3.5-397b-a17b", object: "model", owned_by: "qwen" },
    { id: "gemma-4-26b-a4b-it", object: "model", owned_by: "google" },
    { id: "qwen3.6-35b-a3b", object: "model", owned_by: "qwen" },
    { id: "mistral-medium-3.5-128b", object: "model", owned_by: "mistral" },
    { id: "glm-5.3", object: "model", owned_by: "zai" },
    { id: "deepseek-v4-flash-0731", object: "model", owned_by: "deepseek" },
    { id: "qwen3.8-27b", object: "model", owned_by: "qwen" },
    { id: "lightonocr-3-0.8b", object: "model", owned_by: "" },
    { id: "deepseek-v4.1-flash-1017", object: "model", owned_by: "deepseek" },
  ],
};

const { fetchWithSsrFGuardMock } = vi.hoisted(() => ({ fetchWithSsrFGuardMock: vi.fn() }));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

function serveScalewayAccountModels() {
  fetchWithSsrFGuardMock.mockImplementation(async ({ url }: { url: string }) => ({
    response: Response.json(scalewayAccountModels),
    finalUrl: url,
    release: async () => {},
  }));
}

async function runScalewayCatalog(config: ProviderCatalogContext["config"] = {}) {
  const provider = await registerSingleProviderPlugin(plugin);
  const result = await provider.catalog?.run({
    config,
    env: {},
    providerIds: ["scaleway"],
    resolveProviderApiKey: () => ({ apiKey: "contract-test-key" }),
    resolveProviderAuth: () => ({ apiKey: "contract-test-key", mode: "api_key", source: "env" }),
  } as ProviderCatalogContext);
  if (!result || !("provider" in result)) {
    throw new Error("expected a single-provider scaleway catalog");
  }
  return result.provider;
}

beforeEach(() => {
  clearLiveCatalogCacheForTests();
  serveScalewayAccountModels();
});

afterEach(() => {
  clearLiveCatalogCacheForTests();
  fetchWithSsrFGuardMock.mockReset();
});

it("admits the account's chat models with vendor metadata and keeps ID-evidenced non-text rows off default picks", async () => {
  const provider = await runScalewayCatalog();

  expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://api.scaleway.ai/v1/models" }),
  );

  const models = provider.models ?? [];
  expect(models.map((model) => model.id)).toEqual(
    expect.arrayContaining([
      "glm-5.3",
      "deepseek-v4.1-flash-1017",
      "qwen3.5-397b-a17b",
      "qwen3.8-27b",
      "gemma-4-26b-a4b-it",
      "mistral-medium-3.5-128b",
      "gpt-oss-120b",
      "llama-3.3-70b-instruct",
    ]),
  );

  const glm = models.find((model) => model.id === "glm-5.3");
  expect(glm).toMatchObject({
    contextWindow: 256_000,
    cost: { input: 2.01, output: 6.15 },
  });
  expect(glm?.compat).toMatchObject({ defaultThinkingLevel: "high" });

  for (const nonTextId of ["qwen3-embedding-8b", "whisper-large-v3"]) {
    const row = models.find((model) => model.id === nonTextId);
    expect(row?.inference, `${nonTextId} stays listed for all-views picks`).toMatchObject({
      chatEvidence: "unlikely",
    });
  }
});

it("resolves the stored API key onto a usable provider and lists project-scoped deployments from their own endpoint", async () => {
  const projectScopedBaseUrl = "https://api.scaleway.ai/11223344-5566-7788-99aa-bbccddeeff00/v1";
  const provider = await runScalewayCatalog({
    models: { providers: { scaleway: { baseUrl: projectScopedBaseUrl, models: [] } } },
  });

  expect(provider.apiKey).toBe("contract-test-key");
  expect(provider.baseUrl).toBe(projectScopedBaseUrl);
  expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
    expect.objectContaining({ url: `${projectScopedBaseUrl}/models` }),
  );
});
