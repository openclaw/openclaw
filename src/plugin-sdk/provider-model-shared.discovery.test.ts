import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";
import { defineSelfHostedOpenAICompatibleProvider } from "./provider-model-shared.js";

const fetchWithSsrFGuard = vi.hoisted(() => vi.fn());

vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard,
}));

beforeEach(() => vi.clearAllMocks());

const defaultBaseUrl = "http://127.0.0.1:8000/v1";
const baseUrl = "https://127.0.0.1:8443/v1";
const modelIds = ["declared-model", "extra-model"];

async function discover(id: string, config: OpenClawConfig) {
  const provider = await registerSingleProviderPlugin(
    defineSelfHostedOpenAICompatibleProvider({
      id,
      label: id,
      hint: "Local server",
      groupHint: "Local server",
      defaultBaseUrl,
      apiKeyEnvVar: `${id.toUpperCase()}_API_KEY`,
      modelPlaceholder: "declared-model",
    }),
  );
  return await provider.catalog?.run({
    config,
    env: { CATALOG_FIXTURE: "yes" },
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
  it("preserves explicit non-chat declarations alongside size without probing runtime props", async () => {
    const parameterCount = 4_000_000_000;
    const declarations = [
      { capabilities: { chat: false } },
      { model_type: "embedding" },
      { inference: { chat: false } },
      { capabilities: { chat: true } },
      {},
    ];
    fetchWithSsrFGuard.mockResolvedValueOnce({
      response: Response.json({
        data: declarations.map((declaration, i) => ({
          id: "opaque-" + i,
          parameterCount,
          ...declaration,
        })),
      }),
      finalUrl: `${defaultBaseUrl}/models`,
      release: async () => {},
    });
    const listing = await discover(id, {});
    expect(listing).toMatchObject({
      provider: { models: declarations.map((_, i) => ({ id: "opaque-" + i, parameterCount })) },
    });
    expect(
      listing && "provider" in listing && listing.provider.models.map((m) => m.inference?.chat),
    ).toEqual([false, false, false, undefined, undefined]);
    expect(fetchWithSsrFGuard).toHaveBeenCalledOnce();
  });

  it("lists advertised models using configured headers and request transport", async () => {
    const config: OpenClawConfig = {
      agents: { defaults: { models: { [`${id}/*`]: {} } } },
      models: {
        providers: {
          [id === "sglang" ? "SGLang" : id]: {
            baseUrl,
            apiKey: "fixture-key",
            headers: { "X-Proof": { source: "env", provider: "default", id: "CATALOG_FIXTURE" } },
            request: {
              allowPrivateNetwork: false,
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
          mode: "same-origin",
          headers: {
            Authorization: "Bearer fixture-key",
            "X-Proof": "yes",
            "X-Request": "discovery",
          },
        },
        capture: { sensitiveRequestHeaderNames: expect.arrayContaining(["X-Proof", "X-Request"]) },
        policy: undefined,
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
          url: `${mode === "configured" ? baseUrl : defaultBaseUrl}/models`,
          init: { headers: { Authorization: "Bearer fixture-key" } },
          dispatcherPolicy: undefined,
          timeoutMs: 5_000,
        }),
      );
    },
  );
});
