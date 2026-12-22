import assert from "node:assert/strict";
import {
  createRuntimeEnv,
  registerSingleProviderPlugin,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveAgentModelPrimaryValue } from "openclaw/plugin-sdk/provider-onboard";
import { expect, it, vi } from "vitest";
import { runSingleProviderCatalog } from "../test-support/provider-model-test-helpers.js";
import plugin from "./index.js";
import { buildStencilProvider, STENCIL_MODEL_DISCOVERY_OPTIONS } from "./models.js";

const provider = await registerSingleProviderPlugin(plugin);
const defaultModel = "stencil/deepseek/deepseek-v4.1-flash";

it("registers API-key onboarding with the default model and connection", async () => {
  expect(provider.envVars).toEqual(["STENCIL_API_KEY"]);
  const method = resolveProviderPluginChoice({
    providers: [provider],
    choice: "stencil-api-key",
  })?.method;
  expect(method?.starterModel).toBe(defaultModel);
  assert(method?.runNonInteractive, "Missing omp pass API-key onboarding");
  const resolveApiKey = vi.fn(async () => ({ key: "synthetic-key", source: "profile" as const }));
  const config = await method.runNonInteractive({
    authChoice: "stencil-api-key",
    opts: { stencilApiKey: "synthetic-key" },
    config: {},
    baseConfig: {},
    runtime: createRuntimeEnv(),
    resolveApiKey,
    toApiKeyCredential: () => null,
  });
  expect(resolveApiKey).toHaveBeenCalledWith({
    provider: "stencil",
    flagValue: "synthetic-key",
    flagName: "--stencil-api-key",
    envVar: "STENCIL_API_KEY",
  });
  expect(config?.models?.providers?.stencil).toMatchObject({
    baseUrl: "https://cloud.stencil.so/v1",
    api: "openai-completions",
  });
  expect(resolveAgentModelPrimaryValue(config?.agents?.defaults?.model)).toBe(defaultModel);
});

it("lists the account's models on each vendor's native wire, default first", () => {
  const models = STENCIL_MODEL_DISCOVERY_OPTIONS.projectRows(
    [
      {
        id: "anthropic/claude-opus-5-5",
        contextWindow: 1_000_000,
        capabilities: ["streaming", "tools", "reasoning", "vision"],
        listPrice: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
        available: true,
      },
      { id: "openai/gpt-6.2-sol", available: false },
      { id: "deepseek/deepseek-v4.1-flash", capabilities: ["tools"] },
      {
        id: "openai/gpt-7-nova",
        name: "GPT-7 Nova",
        capabilities: ["tools", "reasoning", "audio"],
      },
      { id: "acme/embedder", capabilities: ["embedding", "tools"] },
    ],
    buildStencilProvider(),
  );
  expect(
    models.map(({ id, api, baseUrl, inference }) => ({ id, api, baseUrl, chat: inference?.chat })),
  ).toEqual([
    { id: "deepseek/deepseek-v4.1-flash", api: undefined, baseUrl: undefined, chat: undefined },
    { id: "acme/embedder", api: undefined, baseUrl: undefined, chat: false },
    {
      id: "anthropic/claude-opus-5-5",
      api: "anthropic-messages",
      baseUrl: "https://cloud.stencil.so",
      chat: undefined,
    },
    { id: "openai/gpt-7-nova", api: "openai-responses", baseUrl: undefined, chat: undefined },
  ]);
  expect(models[2]?.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  expect(models[2]?.thinkingLevelMap).toEqual({ minimal: "low", xhigh: "xhigh", max: "max" });
  expect(models[3]).toMatchObject({ name: "GPT-7 Nova", reasoning: true, input: ["text"] });
});

it("treats models a new pass limits to the omp CLI as unavailable, not as auth failures", () => {
  const classify = (status: number, errorType: string | undefined, errorMessage: string) =>
    provider.classifyFailoverReason?.({ status, errorType, errorMessage });
  expect(classify(403, "grant_client_restricted", "denied")).toBe("model_not_found");
  // Anthropic Messages carries the vendor type only in the serialized error body.
  expect(
    classify(403, undefined, '403 {"error":{"type":"grant_client_restricted","message":"x"}}'),
  ).toBe("model_not_found");
  expect(classify(403, "forbidden", "403 forbidden")).toBeUndefined();
});

it("maps the pass plan and its 5-hour and weekly windows", async () => {
  const fetchUsage = (response: () => Response) =>
    provider.fetchUsageSnapshot?.({
      config: {},
      env: {},
      provider: "stencil",
      token: "synthetic-key",
      timeoutMs: 5000,
      fetchFn: async (url, init) => {
        expect(url).toBe("https://cloud.stencil.so/v1/usage");
        expect(init?.headers).toMatchObject({ Authorization: "Bearer synthetic-key" });
        return response();
      },
    });
  expect(
    await fetchUsage(() =>
      Response.json({
        plan: { status: "active", name: "Pro" },
        windows: {
          rolling5h: { usedFraction: 0.25, resetsAt: 1_800_000_000 },
          weekly7d: { usedFraction: 0, resetsAt: null },
        },
      }),
    ),
  ).toEqual({
    provider: "stencil",
    displayName: "omp pass",
    windows: [
      { label: "5h", usedPercent: 25, resetAt: 1_800_000_000_000 },
      { label: "Week", usedPercent: 0 },
    ],
    plan: "Pro",
  });
  expect((await fetchUsage(() => new Response("private", { status: 401 })))?.error).toBe(
    "HTTP 401",
  );
});

it("lists models and usage for a signed-in pass without an API key", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe("https://cloud.stencil.so/v1/models");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oauth-access");
    return Response.json({
      data: [{ id: "deepseek/deepseek-v4.1-flash", capabilities: ["tools"] }],
    });
  });
  try {
    const catalog = await runSingleProviderCatalog(provider, {
      resolveProviderAuth: () => ({
        apiKey: "stencil-oauth",
        discoveryApiKey: "oauth-access",
        mode: "oauth",
        source: "profile",
        profileId: "stencil:default",
      }),
    });
    expect(catalog.models.map((model) => model.id)).toEqual(["deepseek/deepseek-v4.1-flash"]);
    expect(catalog.apiKey).toBe("stencil-oauth");
  } finally {
    fetchMock.mockRestore();
  }
  await expect(
    provider.resolveUsageAuth?.({
      config: {},
      env: {},
      provider: "stencil",
      resolveApiKeyFromConfigAndStore: () => undefined,
      resolveOAuthToken: async () => ({ token: "oauth-access" }),
    }),
  ).resolves.toEqual({ token: "oauth-access" });
});
