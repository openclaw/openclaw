import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveThinkingProfile } from "../auto-reply/thinking.js";
import * as providerPolicy from "../plugins/provider-policy-surface.js";
import * as activeThinkingPolicy from "../plugins/provider-thinking-active.js";
import { PREPARED_THINKING_POLICY } from "../plugins/provider-thinking-catalog.js";
import type { ProviderDefaultThinkingPolicyContext } from "../plugins/provider-thinking.types.js";
import {
  platformRoute,
  subscriptionRoute as chatGPTRoute,
} from "./model-auth-availability.test-support.js";
import { model, providerConfig } from "./model-catalog-fixtures.test-support.js";
import {
  projectModelCatalogEntryForRoute,
  createConfiguredModelCatalogOverridesResolver,
} from "./model-catalog-route.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { createModelVisibilityPolicy } from "./model-visibility-policy.js";
import { openAIModelCatalogRoutePolicy } from "./openai-model-routes.js";

beforeEach(() => {
  vi.spyOn(openAIModelCatalogRoutePolicy, "resolveIdentity").mockImplementation((entry) => ({
    id: entry.id,
    key: `${entry.provider}/${entry.id}`,
  }));
  vi.spyOn(openAIModelCatalogRoutePolicy, "matchesRoute").mockImplementation(
    (entry, route) => entry.api === route.api && entry.baseUrl === route.baseUrl,
  );
});

const platformEntry: ModelCatalogEntry = {
  provider: "openai",
  id: "gpt-5.5",
  name: "GPT-5.5",
  api: platformRoute.api,
  baseUrl: platformRoute.baseUrl,
  params: { platformOnly: true },
  compat: { supportsTools: false },
};

const chatGPTEntry: ModelCatalogEntry = {
  ...platformEntry,
  api: chatGPTRoute.api,
  baseUrl: chatGPTRoute.baseUrl,
};
const project = (params: Partial<Parameters<typeof projectModelCatalogEntryForRoute>[0]>) =>
  projectModelCatalogEntryForRoute({
    entry: platformEntry,
    projection: { kind: "selected", route: chatGPTRoute },
    ...params,
  });

afterEach(() => vi.restoreAllMocks());
it("keeps a selected non-chat route out of chat choices despite a chat-capable sibling", () => {
  const { entry } = project({
    entry: { ...platformEntry, inference: { chat: true } },
    catalog: [
      { ...platformEntry, inference: { chat: true } },
      { ...chatGPTEntry, inference: { chat: false } },
    ],
  });
  const policy = createModelVisibilityPolicy({
    cfg: {},
    catalog: [entry],
    defaultProvider: entry.provider,
    defaultModel: entry.id,
  });
  expect(policy.allowedCatalog).toEqual([]);
});

it.each([
  ["subscription", chatGPTRoute, "ultra", "fixture-subscription"],
  ["unresolved", undefined, "off", undefined],
] as const)("retains only the %s route's prepared thinking owner", (_, route, expected, owner) => {
  const resolvePolicy = vi.fn((context: ProviderDefaultThinkingPolicyContext) =>
    context.provider === "fixture-platform"
      ? ({ levels: [{ id: "off" }, { id: "high" }], defaultLevel: "high" } as const)
      : ({
          levels: [{ id: "off" }, { id: "max" }, { id: "ultra" }],
          defaultLevel: "ultra",
        } as const),
  );
  const entry = {
    ...platformEntry,
    thinkingPolicyProvider: "fixture-platform",
    [PREPARED_THINKING_POLICY]: { resolve: resolvePolicy },
  };
  const donor = {
    ...chatGPTEntry,
    thinkingPolicyProvider: "fixture-subscription",
    [PREPARED_THINKING_POLICY]: { resolve: resolvePolicy },
  };
  const ambient = vi
    .spyOn(activeThinkingPolicy, "resolveActiveProviderThinkingProfile")
    .mockReturnValue({ levels: [{ id: "off" }], defaultLevel: "off" });
  const { entry: projected } = project({
    entry,
    projection: route ? { kind: "selected", route } : { kind: "unresolved" },
    catalog: [entry, donor],
  });
  expect(projected).not.toHaveProperty("params");
  expect(projected).not.toHaveProperty("compat");
  expect(
    resolveThinkingProfile({
      provider: projected.provider,
      model: projected.id,
      catalog: [projected],
      agentRuntime: "codex",
      providerPolicySource: "active",
    }).defaultLevel,
  ).toBe(expected);
  if (owner) {
    expect(resolvePolicy).toHaveBeenCalledWith(expect.objectContaining({ provider: owner }));
    expect(ambient).not.toHaveBeenCalled();
  } else {
    expect(resolvePolicy).not.toHaveBeenCalled();
    expect(projected).not.toHaveProperty("thinkingPolicyProvider");
    expect(ambient).toHaveBeenCalledOnce();
  }
});

it.each(["api-key", "subscription"] as const)(
  "retains Google route capabilities when only the %s auth class differs",
  (authRequirement) => {
    vi.mocked(openAIModelCatalogRoutePolicy.resolveIdentity).mockRestore();
    vi.mocked(openAIModelCatalogRoutePolicy.matchesRoute).mockRestore();
    const route = {
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      authRequirement,
      requestTransportOverrides: "none",
    } as const;
    const source: ModelCatalogEntry = {
      provider: "google",
      id: "gemini-3.5-flash-lite",
      name: "Gemini Flash Lite",
      api: route.api,
      baseUrl: route.baseUrl,
      contextWindow: 1_000_000,
      reasoning: true,
      input: ["text", "image"],
      compat: { supportsTools: true },
    };
    const { entry, runtimeEntry } = projectModelCatalogEntryForRoute({
      entry: source,
      projection: { kind: "selected", route },
    });
    expect(entry).toMatchObject({
      contextWindow: 1_000_000,
      reasoning: true,
      input: ["text", "image"],
    });
    expect(entry).not.toHaveProperty("authRequirement");
    expect(entry).not.toHaveProperty("compat");
    expect(runtimeEntry.compat).toEqual({ supportsTools: true });
  },
);

it("keeps captured private metadata when a provider route owner returns no routes", () => {
  vi.spyOn(providerPolicy, "resolveDirectBundledProviderPolicySurface").mockReturnValue({
    resolveModelRoutes: () => null,
  });
  const captured: ModelCatalogEntry = {
    ...platformEntry,
    provider: "route-fixture",
    params: { captured: true },
  };
  const { runtimeEntry } = project({
    entry: { ...captured, params: { captured: true, configured: true } },
    catalog: [captured],
    projection: { kind: "selected", route: platformRoute },
  });
  expect(runtimeEntry.params).toEqual({ captured: true });
});

it("selects logical overrides from a legacy fallback", () => {
  const legacy = model("openai/gpt-5.5", "Legacy row", {
    contextWindow: 900_000,
    contextTokens: 500_000,
    reasoning: true,
    input: ["image"],
    maxTokens: 4096,
  });
  const cfg = providerConfig("openai", { baseUrl: platformRoute.baseUrl, models: [legacy] });
  vi.spyOn(openAIModelCatalogRoutePolicy, "resolveIdentity").mockImplementation((entry) => {
    const id = entry.id.replace(/^openai\//u, "");
    return { id, key: `${entry.provider}/${id}` };
  });

  const resolveOverrides = createConfiguredModelCatalogOverridesResolver({ cfg });
  for (const id of ["gpt-5.5", "openai/gpt-5.5", "gpt-5.5"]) {
    expect(resolveOverrides({ ...platformEntry, id })).toEqual({
      name: "Legacy row",
      reasoning: true,
      configuredReasoning: true,
      input: ["image"],
      contextWindow: 900_000,
      contextTokens: 500_000,
    });
  }
});

it("retains Moonshot catalog metadata when the selected route names its native endpoint", () => {
  vi.mocked(openAIModelCatalogRoutePolicy.resolveIdentity).mockRestore();
  vi.mocked(openAIModelCatalogRoutePolicy.matchesRoute).mockRestore();
  const route = {
    api: "openai-completions",
    baseUrl: "https://api.moonshot.ai/v1",
    authRequirement: "api-key",
    requestTransportOverrides: "none",
  } as const;
  const source: ModelCatalogEntry = {
    provider: "moonshot",
    id: "kimi-k3",
    name: "Kimi K3",
    api: route.api,
    baseUrl: route.baseUrl,
    contextWindow: 1_048_576,
    reasoning: true,
    input: ["text", "image", "video"],
    compat: { supportsTools: true },
  };
  const { entry, runtimeEntry } = projectModelCatalogEntryForRoute({
    entry: source,
    projection: { kind: "selected", route },
  });
  expect(entry).toMatchObject({
    id: "kimi-k3",
    contextWindow: 1_048_576,
    reasoning: true,
    input: ["text", "image", "video"],
  });
  expect(entry).not.toHaveProperty("compat");
  expect(runtimeEntry.compat).toEqual({ supportsTools: true });
});

it("retains Moonshot catalog metadata when the selected route is the sibling native endpoint", () => {
  vi.mocked(openAIModelCatalogRoutePolicy.resolveIdentity).mockRestore();
  vi.mocked(openAIModelCatalogRoutePolicy.matchesRoute).mockRestore();
  const route = {
    api: "openai-completions",
    baseUrl: "https://api.moonshot.cn/v1",
    authRequirement: "api-key",
    requestTransportOverrides: "none",
  } as const;
  // The bundled catalog row names the global endpoint; the operator selected the China endpoint.
  const source: ModelCatalogEntry = {
    provider: "moonshot",
    id: "kimi-k3",
    name: "Kimi K3",
    api: "openai-completions",
    baseUrl: "https://api.moonshot.ai/v1",
    contextWindow: 1_048_576,
    reasoning: true,
    input: ["text", "image", "video"],
    compat: { supportsTools: true },
  };
  const { entry, runtimeEntry } = projectModelCatalogEntryForRoute({
    entry: source,
    projection: { kind: "selected", route },
  });
  expect(entry).toMatchObject({
    id: "kimi-k3",
    baseUrl: "https://api.moonshot.cn/v1",
    contextWindow: 1_048_576,
    reasoning: true,
    input: ["text", "image", "video"],
  });
  expect(entry).not.toHaveProperty("compat");
  expect(runtimeEntry.compat).toEqual({ supportsTools: true });
});
