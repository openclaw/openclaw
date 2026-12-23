import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { applyModelProviderToolPolicy } from "./agent-tools.model-provider-policy.js";
import { resolveNativeWebSearchRoute } from "./native-web-search.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";

const model = {
  modelProvider: "anthropic",
  modelApi: "anthropic-messages",
  modelBaseUrl: "https://api.anthropic.com",
  modelId: "claude-sonnet-4-6",
};

afterEach(() => vi.unstubAllEnvs());

it("only replaces managed search on an explicitly admitted Google publisher route", () => {
  vi.stubEnv("ANTHROPIC_VERTEX_PROJECT_ID", "search-project");
  const modelParams = { vertexWebSearchProject: "search-project" };
  const modelId = "claude-sonnet-5-5";
  const modelBaseUrl = "https://aiplatform.googleapis.com";
  const configured = {
    id: modelId,
    name: modelId,
    params: modelParams,
    reasoning: true,
    input: ["text" as const],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    maxTokens: 8192,
  };
  const config: OpenClawConfig = {
    models: { providers: { "anthropic-vertex": { baseUrl: modelBaseUrl, models: [configured] } } },
  };
  const params = {
    config,
    modelId,
    modelParams,
    modelProvider: "anthropic-vertex",
    modelApi: "anthropic-messages",
    modelBaseUrl,
  };
  for (const baseUrl of [
    modelBaseUrl,
    "https://aiplatform.us.rep.googleapis.com/v1",
    "https://aiplatform.eu.rep.googleapis.com",
  ]) {
    expect(resolveNativeWebSearchRoute({ ...params, modelBaseUrl: baseUrl }).kind).toBe("native");
  }
  const tools = [createStubTool("web_search"), createStubTool("web_fetch")];
  expect(applyModelProviderToolPolicy(tools, params).map((t) => t.name)).toEqual(["web_fetch"]);
  for (const [id, endpoint, expected] of [
    ["claude-sonnet-4-6", "https://us-east5-aiplatform.googleapis.com", "native"],
    ["claude-sonnet-4-6", "https://aiplatform.us.rep.googleapis.com", "managed"],
    ["claude-opus-4-5@20251101", "https://asia-southeast1-aiplatform.googleapis.com/v1", "native"],
    ["claude-haiku-4-5@20251001", "https://asia-southeast1-aiplatform.googleapis.com", "managed"],
    ["claude-mythos-5", modelBaseUrl, "managed"],
    ["alias", modelBaseUrl, "managed"],
  ] as const) {
    const configuredModel = {
      ...configured,
      id,
      params: { ...modelParams, canonicalModelId: modelId },
    };
    expect(
      resolveNativeWebSearchRoute({
        ...params,
        modelBaseUrl: endpoint,
        modelId: id,
        modelParams: configuredModel.params,
        config: {
          models: {
            providers: { "anthropic-vertex": { baseUrl: endpoint, models: [configuredModel] } },
          },
        },
      }).kind,
    ).toBe(expected);
  }
  for (const patch of [
    { config: {} },
    { modelParams: {} },
    { modelParams: { vertexWebSearchProject: "other-project" } },
    { modelApi: "bedrock-converse-stream" },
    { modelProvider: "amazon-bedrock" },
    { modelProvider: "anthropic" },
    { modelBaseUrl: "https://api.anthropic.com" },
    { modelBaseUrl: "https://aiplatform.googleapis.com/proxy" },
    { modelBaseUrl: "https://aiplatform.googleapis.com.evil.test" },
    { modelBaseUrl: "https://us-east5-aiplatform.googleapis.com" },
    { modelBaseUrl: "https://claude.googleapis.com" },
    { modelBaseUrl: "http://aiplatform.googleapis.com" },
    { config: { ...config, tools: { web: { search: { provider: "brave" } } } } },
  ]) {
    expect(resolveNativeWebSearchRoute({ ...params, ...patch }).kind, JSON.stringify(patch)).toBe(
      "managed",
    );
  }
  expect(
    resolveNativeWebSearchRoute({
      ...params,
      config: { ...config, tools: { deny: ["web_search"] } },
    }),
  ).toEqual({ kind: "disabled", reason: "tool_policy_denied" });
  expect(
    resolveNativeWebSearchRoute({
      ...params,
      config: { ...config, tools: { web: { search: { enabled: false } } } },
    }),
  ).toEqual({ kind: "disabled", reason: "globally_disabled" });
});

it.each([
  { name: "direct Messages", config: {}, native: true },
  {
    name: "explicit managed provider",
    config: { tools: { web: { search: { provider: "brave" } } } },
    native: false,
  },
  { name: "proxied Messages", config: {}, baseUrl: "https://proxy.example/v1", native: false },
] satisfies Array<{ name: string; config: OpenClawConfig; baseUrl?: string; native: boolean }>)(
  "offers only the selected search route for $name",
  ({ config, baseUrl, native }) => {
    const params = { ...model, modelBaseUrl: baseUrl ?? model.modelBaseUrl, config };
    expect(resolveNativeWebSearchRoute(params)).toEqual(
      native
        ? { kind: "native", provider: "anthropic", transport: "anthropic-messages" }
        : { kind: "managed" },
    );
    const tools = [createStubTool("web_search"), createStubTool("web_fetch")];
    expect(applyModelProviderToolPolicy(tools, params).map((tool) => tool.name)).toEqual(
      native ? ["web_fetch"] : ["web_search", "web_fetch"],
    );
  },
);

it("does not offer native or managed search on a tool-free model", () => {
  expect(resolveNativeWebSearchRoute({ ...model, modelSupportsTools: false })).toEqual({
    kind: "unavailable",
    reason: "model_tools_disabled",
  });
  const tools = [createStubTool("web_search")];
  expect(
    applyModelProviderToolPolicy(tools, { ...model, modelCompat: { supportsTools: false } }),
  ).toEqual([]);
});

it.each([
  { config: { tools: { web: { search: { enabled: false } } } }, reason: "globally_disabled" },
  { config: { tools: { deny: ["web_search"] } }, reason: "tool_policy_denied" },
])("disables native Messages search when $reason", ({ config, reason }) => {
  expect(resolveNativeWebSearchRoute({ ...model, config })).toEqual({ kind: "disabled", reason });
});
