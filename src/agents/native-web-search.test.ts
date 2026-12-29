import { expect, it } from "vitest";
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
