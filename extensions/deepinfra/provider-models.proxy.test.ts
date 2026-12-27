import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

import { buildDeepInfraApiKeyCatalog } from "./provider-catalog.js";

afterEach(() => {
  clearLiveCatalogCacheForTests();
  fetchWithSsrFGuardMock.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DeepInfra model discovery proxy policy", () => {
  it.each([
    { label: "default", timeouts: undefined, metadataMs: 5000, pricingMs: 5000 },
    {
      label: "configured",
      timeouts: {
        "plugin.deepinfra.model-discovery": 16_000,
        "plugin.deepinfra.pricing-discovery": 2000,
      },
      metadataMs: 16_000,
      pricingMs: 2000,
    },
  ])(
    "pairs both anonymous guarded requests with release and their $label budgets",
    async ({ timeouts, metadataMs, pricingMs }) => {
      vi.useFakeTimers({ toFake: ["performance"] });
      const signal = new AbortController().signal;
      const releases: ReturnType<typeof vi.fn>[] = [];
      fetchWithSsrFGuardMock.mockImplementation(async ({ url }) => {
        const release = vi.fn(async () => undefined);
        releases.push(release);
        const body = url.endsWith("/models/list")
          ? [
              {
                model_name: "fixture/chat",
                pricing: {
                  type: "tokens",
                  cents_per_input_token: 0.0002,
                  cents_per_output_token: 0.001,
                },
              },
            ]
          : { data: [{ id: "fixture/chat", metadata: { tags: ["chat"] } }] };
        return {
          finalUrl: url,
          response: Response.json(body),
          release,
        };
      });
      const acquisition = buildDeepInfraApiKeyCatalog({
        config: { timeouts },
        signal,
        env: {},
        resolveProviderApiKey: () => ({ apiKey: "fixture" }),
        resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      });
      await expect(acquisition).resolves.toMatchObject({
        provider: { models: [{ id: "fixture/chat" }] },
      });
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
      expect(new Set(fetchWithSsrFGuardMock.mock.calls.map(([request]) => request.url))).toEqual(
        new Set([
          "https://api.deepinfra.com/models/list",
          "https://api.deepinfra.com/v1/openai/models?sort_by=openclaw&filter=with_meta",
        ]),
      );
      for (const [request] of fetchWithSsrFGuardMock.mock.calls) {
        expect(request.mode).toBe("trusted_env_proxy");
        expect(new Headers(request.init.headers).has("authorization")).toBe(false);
        expect(request.signal).toBe(signal);
        expect(request.timeoutMs).toBe(
          request.url.endsWith("/models/list") ? pricingMs : metadataMs,
        );
      }
      expect(releases).toHaveLength(2);
      for (const release of releases) {
        expect(release).toHaveBeenCalledOnce();
      }
    },
  );
});
