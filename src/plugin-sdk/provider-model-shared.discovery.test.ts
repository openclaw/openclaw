import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";
import { defineSelfHostedOpenAICompatibleProvider } from "./provider-model-shared.js";

const fetchWithSsrFGuard = vi.hoisted(() => vi.fn());

vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard,
}));

beforeEach(() => {
  vi.clearAllMocks();
  // Exercise real discovery instead of its test-environment network short circuit.
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("NODE_ENV", "production");
});

afterEach(() => vi.unstubAllEnvs());

const baseUrl = "http://127.0.0.1:8000/v1";
const modelIds = ["declared-model", "extra-model"];

async function discover(id: string, config: OpenClawConfig) {
  const provider = await registerSingleProviderPlugin(
    defineSelfHostedOpenAICompatibleProvider({
      id,
      label: id,
      hint: "Local server",
      groupHint: "Local server",
      defaultBaseUrl: baseUrl,
      apiKeyEnvVar: `${id.toUpperCase()}_API_KEY`,
      modelPlaceholder: "declared-model",
    }),
  );
  return await provider.catalog?.run({
    config,
    env: {},
    resolveProviderApiKey: () => ({
      apiKey: "fixture-key",
      discoveryApiKey: "fixture-key",
    }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
}

function respondToDiscovery(requiredHeader?: string) {
  fetchWithSsrFGuard.mockImplementation(async ({ init }: { init: RequestInit }) => ({
    response:
      requiredHeader && new Headers(init.headers).get("x-proof") !== requiredHeader
        ? new Response(null, { status: 401 })
        : Response.json({ data: modelIds.map((id) => ({ id })) }),
    finalUrl: `${baseUrl}/models`,
    release: async () => {},
  }));
}

describe.each(["vllm", "sglang"])("%s shared catalog discovery", (id) => {
  it("lists advertised models using configured headers and request transport", async () => {
    const config: OpenClawConfig = {
      agents: { defaults: { models: { [`${id}/*`]: {} } } },
      models: {
        providers: {
          [id]: {
            baseUrl,
            apiKey: "fixture-key",
            headers: { "X-Proof": "yes" },
            request: {
              headers: { "X-Request": "discovery" },
              proxy: {
                mode: "explicit-proxy",
                url: "https://proxy.example:8443",
                tls: { ca: "fixture-proxy-ca" },
              },
            },
            models: [buildCatalogModel("declared-model")],
          },
        },
      },
    };
    const original = structuredClone(config);
    respondToDiscovery("yes");

    await expect(discover(id, config)).resolves.toMatchObject({
      provider: { models: [{ id: "declared-model" }, { id: "extra-model" }] },
    });
    expect(fetchWithSsrFGuard).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: `${baseUrl}/models`,
        init: {
          headers: {
            Authorization: "Bearer fixture-key",
            "X-Proof": "yes",
            "X-Request": "discovery",
          },
        },
        dispatcherPolicy: {
          mode: "explicit-proxy",
          proxyUrl: "https://proxy.example:8443",
          proxyTls: { ca: "fixture-proxy-ca" },
        },
        timeoutMs: 5_000,
      }),
    );
    expect(config).toEqual(original);
  });

  it.each(["configured", "env-only"])(
    "keeps %s discovery without custom headers unchanged",
    async (mode) => {
      const config: OpenClawConfig =
        mode === "configured"
          ? {
              agents: { defaults: { models: { [`${id}/*`]: {} } } },
              models: { providers: { [id]: { baseUrl, models: [] } } },
            }
          : {};
      respondToDiscovery();

      await expect(discover(id, config)).resolves.toMatchObject({
        provider: { models: [{ id: "declared-model" }, { id: "extra-model" }] },
      });
      expect(fetchWithSsrFGuard).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          url: `${baseUrl}/models`,
          init: { headers: { Authorization: "Bearer fixture-key" } },
          dispatcherPolicy: undefined,
          timeoutMs: 5_000,
        }),
      );
    },
  );
});
