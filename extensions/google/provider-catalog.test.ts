import {
  clearLiveCatalogCacheForTests,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadGoogleLiveCatalog } from "./provider-catalog-runtime.js";
import {
  buildGoogleStaticCatalogProvider,
  buildGoogleVertexStaticCatalogProvider,
} from "./provider-catalog.js";
import { resolveGoogleThinkingProfile } from "./provider-policy.js";

const geminiFields = {
  reasoning: true,
  input: ["text", "image", "video"],
  contextWindow: 1_048_576,
  maxTokens: 65_536,
  compat: { codeMode: "preferred" },
};
function expectedGemini(
  id: string,
  name: string,
  thinkingLevelMap?: Record<string, string | null>,
) {
  return expect.objectContaining({
    id,
    name,
    ...geminiFields,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  });
}
function liveRow(id: string, displayName = id, overrides: Record<string, unknown> = {}) {
  return {
    name: `models/${id}`,
    displayName,
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    supportedGenerationMethods: ["generateContent"],
    thinking: true,
    ...overrides,
  };
}
function inventory(body: unknown): LiveModelCatalogFetchGuard {
  return vi.fn(async ({ url }) => ({
    response: Response.json(body),
    finalUrl: url,
    release: async () => undefined,
  }));
}
async function discover(fetchGuard: LiveModelCatalogFetchGuard, strict = false) {
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(fetchGuard);
  return (
    await loadGoogleLiveCatalog({
      discoveryMode: strict ? "strict" : undefined,
      apiKey: "GEMINI_API_KEY",
      discoveryApiKey: "resolved-google-key",
    })
  ).provider;
}

beforeEach(() => clearLiveCatalogCacheForTests());
afterEach(() => vi.restoreAllMocks());

it("keeps Google AI Studio and Vertex model ids aligned", () => {
  const models = buildGoogleStaticCatalogProvider().models;
  expect(buildGoogleVertexStaticCatalogProvider().models.map((model) => model.id)).toEqual(
    models.map((model) => model.id),
  );
  expect(models[0]).toEqual(
    expectedGemini("gemini-4-carbon", "Gemini Carbon", { minimal: null, xhigh: null }),
  );
});

it("lists catalogued Gemini models under their catalog names whatever their id shape", async () => {
  const provider = await discover(
    inventory({
      models: [
        liveRow("gemini-helium", "Gemini Helium"),
        liveRow("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
      ],
    }),
  );

  expect(provider.models).toEqual([
    expectedGemini("gemini-4-hydrogen", "Gemini Hydrogen", { minimal: null, xhigh: "xhigh" }),
    expectedGemini("gemini-helium", "Gemini Helium", {
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    }),
  ]);
  expect(provider.models[1]?.cost).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.075 });
});

it.each([
  { id: "gemini-4-neon", minimal: null, xhigh: "xhigh" },
  { id: "gemini-4-hydrogen", minimal: null, xhigh: "xhigh" },
  { id: "gemini-helium", minimal: "minimal", xhigh: "xhigh" },
  { id: "gemini-4-carbon", minimal: null, xhigh: null },
])("keeps $id thinking levels when models.list omits thinking", async ({ id, minimal, xhigh }) => {
  const provider = await discover(
    inventory({ models: [liveRow(id, id, { thinking: undefined })] }),
  );
  const model = provider.models[0];

  expect(model?.reasoning).toBe(true);
  expect(model?.thinkingLevelMap).toMatchObject({ minimal, xhigh });
  expect(
    resolveGoogleThinkingProfile({
      provider: "google",
      modelId: id,
      reasoning: model?.reasoning,
      thinkingLevelMap: model?.thinkingLevelMap,
    })?.levels.map((level) => level.id),
  ).toEqual(["off", "minimal", "low", "medium", "high", ...(xhigh ? ["xhigh"] : [])]);
});

it("builds the authenticated text catalog from Google models.list metadata", async () => {
  const release = vi.fn(async () => undefined);
  const firstPage = {
    models: [
      liveRow("gemini-3.6-flash", "Gemini 3.6 Flash", {
        supportedGenerationMethods: ["generateContent", "countTokens"],
      }),
      liveRow("gemma-3-1b-it", "Gemma 3 1B", { thinking: undefined }),
      liveRow("gemini-3.1-flash-image"),
      liveRow("gemini-embedding-2-preview", undefined, {
        supportedGenerationMethods: ["embedContent"],
      }),
    ],
    nextPageToken: "page-2",
  };
  const secondPage = {
    models: [
      liveRow("gemini-4-argon", "Gemini 4 Argon"),
      liveRow("gemma-3-4b-it", "Gemma 3 4B", { thinking: undefined }),
    ],
  };
  const fetchGuard: LiveModelCatalogFetchGuard = vi.fn(async ({ url }) => ({
    response: Response.json(
      new URL(url).searchParams.get("pageToken") === "page-2" ? secondPage : firstPage,
    ),
    finalUrl: url,
    release,
  }));

  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const provider = await discover(fetchGuard, true).finally(() => clock.mockRestore());

  expect(provider.apiKey).toBe("GEMINI_API_KEY");
  expect(provider.models).toEqual([
    expectedGemini("gemini-3.6-flash", "Gemini 3.6 Flash"),
    expectedGemini("gemini-4-argon", "Gemini 4 Argon", { minimal: null }),
    expect.objectContaining({ id: "gemma-3-1b-it", name: "Gemma 3 1B", input: ["text"] }),
    expect.objectContaining({
      id: "gemma-3-4b-it",
      name: "Gemma 3 4B",
      input: ["text", "image"],
    }),
  ]);
  expect(provider.models.find((model) => model.id === "gemini-4-argon")?.cost).toMatchObject({
    input: 4,
    output: 20,
    cacheRead: 0.2,
  });
  expect(provider.models.find((model) => model.id === "gemma-3-1b-it")?.cost.input).toBe(0);
  expect(
    provider.models
      .filter((model) => model.id.startsWith("gemma-"))
      .every((model) => model.compat === undefined),
  ).toBe(true);
  const request = vi.mocked(fetchGuard).mock.calls[0]?.[0];
  expect(request?.url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
  );
  expect(new Headers(request?.init?.headers).get("x-goog-api-key")).toBe("resolved-google-key");
  expect(vi.mocked(fetchGuard).mock.calls[1]?.[0].url).toBe(
    "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=page-2",
  );
  expect(release).toHaveBeenCalledTimes(2);
});

it("propagates static compat to discovered id variants of the same weights", async () => {
  const supported = [
    "gemini-3.5-flash",
    "gemini-3.5-flash-preview-06-17",
    "gemini-flash-latest",
    "gemini-flash-lite-latest",
    "gemini-pro-latest",
  ];
  const ids = [...supported, "gemini-2.5-flash-preview-05-20", "gemini-3.9-flash"];
  vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockImplementation(
    inventory({ models: ids.map((id) => liveRow(id)) }),
  );
  const { provider } = await loadGoogleLiveCatalog({ apiKey: "GEMINI_API_KEY" });
  for (const id of ids) {
    const model = provider.models.find((entry) => entry.id === id);
    expect(model, id).toBeDefined();
    expect(model?.compat, id).toEqual(
      supported.includes(id) ? { codeMode: "preferred" } : undefined,
    );
  }
});

it("preserves a successful empty text inventory", async () => {
  const fetchGuard = inventory({});
  const provider = await discover(fetchGuard, true);

  expect(provider.models).toEqual([]);
  const advisory = await discover(fetchGuard);
  expect(advisory.models).toEqual(buildGoogleStaticCatalogProvider().models);
});

it.each([{ models: "invalid" }, { models: [null] }])(
  "rejects a malformed inventory: %j",
  async (body) => {
    await expect(discover(inventory(body), true)).rejects.toThrow("invalid model");
  },
);
