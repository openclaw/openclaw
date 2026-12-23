import type { ProviderNativeWebSearchPolicyContext } from "openclaw/plugin-sdk/provider-model-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveNativeWebFetch, resolveNativeWebSearch } from "./provider-policy-api.js";

const direct: ProviderNativeWebSearchPolicyContext = {
  provider: "anthropic",
  api: "anthropic-messages",
};

describe("Anthropic hosted web tools", () => {
  beforeEach(() => vi.stubEnv("ANTHROPIC_BASE_URL", undefined));
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "https://api.anthropic.com", "https://api.anthropic.com/v1/"])(
    "uses the official Messages endpoint (%s)",
    (baseUrl) => {
      expect(resolveNativeWebSearch({ ...direct, baseUrl })).toBe(true);
      expect(resolveNativeWebFetch({ ...direct, baseUrl })).toBe(true);
    },
  );

  it.each([
    ["", true],
    [" Auto ", true],
    [" OpenAI ", true],
    ["brave", false],
  ] as const)("respects the configured search provider %j", (provider, expected) => {
    expect(
      resolveNativeWebSearch({ ...direct, config: { tools: { web: { search: { provider } } } } }),
    ).toBe(expected);
  });

  it.each([
    { enabled: false },
    { provider: "firecrawl" },
    { provider: "auto" },
    { maxChars: 4000 },
    { maxCharsCap: 800 },
    { maxRedirects: 0 },
    { maxResponseBytes: 32_000 },
    { timeoutSeconds: 2 },
    { readability: false },
    { cacheTtlMinutes: 0 },
    { headers: { "X-Routing-Target": "staging" } },
    { userAgent: "custom-fetch-client" },
    { useTrustedEnvProxy: true },
    { ssrfPolicy: { blockedHostnames: ["private.example"] } },
  ])("disables hosted fetch for fetch config %j without changing search", (fetch) => {
    const route = { ...direct, config: { tools: { web: { fetch } } } };
    expect(resolveNativeWebFetch(route)).toBe(false);
    expect(resolveNativeWebSearch(route)).toBe(true);
  });

  it("honors the global off switch", () => {
    expect(
      resolveNativeWebSearch({
        ...direct,
        config: { tools: { web: { search: { enabled: false } } } },
      }),
    ).toBe(false);
  });

  it.each([
    { provider: "amazon-bedrock" },
    { provider: "google-vertex" },
    { provider: "claude-cli" },
    { api: "openai-responses" },
    { baseUrl: "https://proxy.example/v1" },
    { baseUrl: "https://api.anthropic.com/proxy" },
    { baseUrl: "http://api.anthropic.com" },
  ])("leaves other routes managed (%j)", (override) => {
    expect(resolveNativeWebSearch({ ...direct, ...override })).toBe(false);
    expect(resolveNativeWebFetch({ ...direct, ...override })).toBe(false);
  });

  it("keeps fetch on the Gateway when managed destination filtering is active", () => {
    vi.stubEnv("OPENCLAW_PROXY_ACTIVE", "1");
    expect(resolveNativeWebFetch(direct)).toBe(false);
  });

  it("uses the same environment fallback as the transport", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example/v1");
    expect(resolveNativeWebSearch(direct)).toBe(false);
    expect(resolveNativeWebFetch(direct)).toBe(false);
    expect(resolveNativeWebSearch({ ...direct, baseUrl: "https://api.anthropic.com" })).toBe(true);
  });
});
