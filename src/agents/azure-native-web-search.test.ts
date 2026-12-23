import { describe, expect, it, vi } from "vitest";
import { resolveNativeWebSearchRoute } from "./native-web-search.js";

const resource = "https://example.openai.azure.com";
const v1 = resource + "/openai/v1";
const compatible = "https://example.services.ai.azure.com/openai/v1";
const dated = "2024-12-01-preview";

it.each([
  { name: "explicit v1", baseUrl: v1, expected: "native" },
  { name: "equivalent override root", baseUrl: v1, override: resource, expected: "native" },
  {
    name: "equivalent override prefix",
    baseUrl: v1,
    override: resource + "/openai",
    expected: "native",
  },
  { name: "equivalent override v1", baseUrl: v1, override: v1 + "/", expected: "native" },
  { name: "managed resource root", baseUrl: resource, expected: "managed" },
  {
    name: "legacy managed path",
    baseUrl: resource + "/openai",
    version: dated,
    expected: "managed",
  },
  { name: "dated version on a versioned client", baseUrl: v1, version: dated, expected: "managed" },
  {
    name: "dated image version on a compatible v1 client",
    baseUrl: compatible,
    version: dated,
    expected: "native",
  },
  {
    name: "official package override does not promote a custom embedded URL",
    baseUrl: "https://custom.example/openai/v1",
    override: v1,
    expected: "managed",
  },
  {
    name: "package-only override does not move embedded chat",
    baseUrl: v1,
    override: "https://other.openai.azure.com/openai/v1",
    expected: "native",
  },
])(
  "selects Web IQ from the embedded Azure client's actual route: $name",
  ({ baseUrl, override, version, expected }) => {
    try {
      vi.stubEnv("AZURE_OPENAI_RESOURCE_NAME", undefined);
      vi.stubEnv("AZURE_OPENAI_BASE_URL", override);
      vi.stubEnv("AZURE_OPENAI_API_VERSION", version);
      expect(
        resolveNativeWebSearchRoute({
          modelProvider: "azure-openai-responses",
          modelApi: "azure-openai-responses",
          modelId: "gpt-5.5",
          modelBaseUrl: baseUrl,
          config: { tools: { web: { search: { azureWebIQ: { enabled: true } } } } },
        }).kind,
      ).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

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
