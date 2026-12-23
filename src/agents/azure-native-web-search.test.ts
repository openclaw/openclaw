import { describe, expect, it } from "vitest";
import { resolveNativeWebSearchRoute } from "./native-web-search.js";

describe.each([
  {
    modelProvider: "microsoft-foundry",
    modelApi: "openai-responses",
    modelId: "prod",
    modelParams: { canonicalModelId: "gpt-5.5" },
  },
  {
    modelProvider: "azure-openai-responses",
    modelApi: "azure-openai-responses",
    modelId: "gpt-5.5",
  },
])("$modelProvider search selection", (model) => {
  const route = { ...model, modelBaseUrl: "https://example.openai.azure.com/openai/v1" };
  it("chooses only native search unless managed, disabled, or denied", () => {
    expect(resolveNativeWebSearchRoute(route)).toMatchObject({
      kind: "native",
      label: "Microsoft Web IQ",
    });
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { web: { search: { provider: "openai" } } } },
      }).kind,
    ).toBe("managed");
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { web: { search: { enabled: false } } } },
      }),
    ).toEqual({ kind: "disabled", reason: "globally_disabled" });
    expect(
      resolveNativeWebSearchRoute({ ...route, config: { tools: { deny: ["web_search"] } } }),
    ).toEqual({ kind: "disabled", reason: "tool_policy_denied" });
    expect(
      resolveNativeWebSearchRoute({ ...route, modelBaseUrl: "https://proxy.example/openai/v1" })
        .kind,
    ).toBe("managed");
  });
});
