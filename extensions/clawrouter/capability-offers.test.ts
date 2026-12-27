import * as providerHttp from "openclaw/plugin-sdk/provider-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchClawRouterCapabilityOffers,
  resolveClawRouterCapabilityHttpContext,
} from "./capability-offers.js";

async function readOffers(
  payload: unknown,
  baseUrl: string,
  budgets: Pick<
    Parameters<typeof fetchClawRouterCapabilityOffers>[0],
    "cfg" | "timeoutMs" | "remainingOperationMs"
  > = {},
) {
  const release = vi.fn(async () => undefined);
  vi.spyOn(providerHttp, "fetchWithTimeoutGuarded").mockResolvedValueOnce({
    response: Response.json(payload),
    finalUrl: baseUrl + "/catalog",
    release,
  });
  const offers = await fetchClawRouterCapabilityOffers({
    context: resolveClawRouterCapabilityHttpContext(
      {
        models: {
          providers: {
            clawrouter: { baseUrl, models: [] },
          },
        },
      },
      "synthetic-router-key",
    ),
    ...budgets,
  });
  expect(release).toHaveBeenCalledOnce();
  return offers;
}

function catalog(offerPatch = {}, providerPatch = {}) {
  return {
    version: "clawrouter.client-catalog.v1",
    providers: [
      {
        id: "tavily",
        allowed: true,
        executable: true,
        nativeBaseUrl: "/v1/native/tavily",
        routes: [
          {
            endpoint: "search",
            path: "/search",
            methods: ["POST"],
            requestFormat: "tavily.search",
            responseFormat: "tavily.search",
          },
        ],
        models: [],
        offers: [
          {
            endpoint: "search",
            modelId: null,
            transport: "http",
            routeKind: "native",
            route: "/v1/native/tavily/search",
            eligible: true,
            affordability: "request-dependent",
            ...offerPatch,
          },
        ],
        ...providerPatch,
      },
    ],
  };
}

describe("ClawRouter capability offer projection", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    { configured: undefined, explicit: undefined, remaining: undefined, expected: 5_000 },
    { configured: 0, explicit: undefined, remaining: undefined, expected: 5_000 },
    { configured: 600, explicit: undefined, remaining: undefined, expected: 600 },
    { configured: 45_000, explicit: undefined, remaining: undefined, expected: 45_000 },
    { configured: 600, explicit: 18_000, remaining: undefined, expected: 18_000 },
    { configured: 45_000, explicit: undefined, remaining: 150, expected: 150 },
  ])(
    "passes $expected ms to catalog transport (configured=$configured, explicit=$explicit, remaining=$remaining)",
    async ({ configured, explicit, remaining, expected }) => {
      vi.spyOn(performance, "now").mockReturnValue(100);
      await readOffers(catalog(), "https://router.example/v1", {
        cfg: {
          timeouts:
            configured === undefined
              ? {}
              : { "plugin.clawrouter.capability-discovery": configured },
        },
        timeoutMs: explicit,
        remainingOperationMs: remaining === undefined ? undefined : () => remaining,
      });
      expect(vi.mocked(providerHttp.fetchWithTimeoutGuarded).mock.calls[0]?.[2]).toBe(expected);
    },
  );

  it("joins model-less search and manifest offers to their declared native format", async () => {
    const native = await readOffers(catalog(), "https://router.example/v1");
    expect(native).toEqual([
      {
        providerId: "tavily",
        endpoint: "search",
        path: "/search",
        url: "https://router.example/v1/native/tavily/search",
        routeKind: "native",
        methods: ["POST"],
        requestFormat: "tavily.search",
        responseFormat: "tavily.search",
      },
    ]);
    const manifest = await readOffers(
      catalog({
        routeKind: "manifest",
        route: "/v1/proxy/tavily/search",
      }),
      "https://other.example/prefix/v1",
    );
    expect(manifest[0]?.url).toBe("https://other.example/prefix/v1/proxy/tavily/search");
  });

  it("does not infer grants, formats, models, transports or external destinations", async () => {
    for (const patch of [
      { eligible: false },
      { affordability: "exact-blocked" },
      { transport: "websocket" },
      { modelId: "tavily/not-listed" },
      { modelId: undefined },
      { endpoint: "missing" },
      { routeKind: "playground" },
      { route: "https://upstream.example/search" },
      { routeKind: "unified", route: "/v1/search" },
    ]) {
      expect(await readOffers(catalog(patch), "https://router.example/v1")).toEqual([]);
    }
    for (const patch of [
      { allowed: false },
      { executable: false },
      { routes: [] },
      { nativeBaseUrl: "https://upstream.example" },
    ]) {
      expect(await readOffers(catalog({}, patch), "https://router.example/v1")).toEqual([]);
    }
  });

  it("resolves only the listed model's template without allowing path injection", async () => {
    const body = catalog(
      { modelId: "tavily/fixture", route: "/v1/native/tavily/models/${model}" },
      {
        models: [{ id: "tavily/fixture", upstream: "name/with?query" }],
        routes: [
          {
            endpoint: "search",
            path: "/models/${model}",
            methods: ["POST"],
            requestFormat: "fixture.generate",
            responseFormat: "fixture.generate",
          },
        ],
      },
    );
    expect((await readOffers(body, "https://router.example/v1"))[0]?.url).toBe(
      "https://router.example/v1/native/tavily/models/name%2Fwith%3Fquery",
    );
  });
});
