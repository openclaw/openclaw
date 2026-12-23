import { describe, expect, it, vi } from "vitest";
import { resolveNativeWebSearchRoute } from "./native-web-search.js";

it("resolves equivalent Azure resource roots without moving deployment metadata to a different resource", () => {
  const base = "https://example.openai.azure.com";
  const active = {
    modelProvider: "azure-openai-responses",
    modelApi: "azure-openai-responses",
    modelId: "gpt-5.5",
    modelBaseUrl: base,
    config: { tools: { web: { search: { azureWebIQ: { enabled: true } } } } },
  };
  try {
    vi.stubEnv("AZURE_OPENAI_RESOURCE_NAME", undefined);
    for (const endpoint of [undefined, base, base + "/openai", base + "/openai/v1/"]) {
      vi.stubEnv("AZURE_OPENAI_BASE_URL", endpoint);
      expect(resolveNativeWebSearchRoute(active).kind).toBe("native");
    }
    vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://other.openai.azure.com/openai/v1");
    expect(resolveNativeWebSearchRoute(active).kind).toBe("managed");
  } finally {
    vi.unstubAllEnvs();
  }
});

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
  const optIn = { azureWebIQ: { enabled: true } };
  it("leaves eligible upgrades on the managed path until explicitly enabled", () => {
    for (const search of [undefined, { enabled: true }, { azureWebIQ: { enabled: false } }]) {
      expect(
        resolveNativeWebSearchRoute({ ...route, config: { tools: { web: { search } } } }),
      ).toEqual({ kind: "managed", availableButOff: "Microsoft Web IQ" });
    }
    expect(
      resolveNativeWebSearchRoute({ ...route, modelBaseUrl: "https://proxy.example/openai/v1" }),
    ).toEqual({ kind: "managed" });
  });
  it("uses opted-in native search unless managed, disabled, or denied", () => {
    expect(
      resolveNativeWebSearchRoute({ ...route, config: { tools: { web: { search: optIn } } } }),
    ).toMatchObject({
      kind: "native",
      label: "Microsoft Web IQ",
    });
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { web: { search: { ...optIn, provider: "openai" } } } },
      }).kind,
    ).toBe("managed");
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { web: { search: { ...optIn, enabled: false } } } },
      }),
    ).toEqual({ kind: "disabled", reason: "globally_disabled" });
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { deny: ["web_search"], web: { search: optIn } } },
      }),
    ).toEqual({ kind: "disabled", reason: "tool_policy_denied" });
    expect(
      resolveNativeWebSearchRoute({
        ...route,
        config: { tools: { web: { search: optIn } } },
        modelBaseUrl: "https://proxy.example/openai/v1",
      }),
    ).toEqual({ kind: "managed" });
  });
});
