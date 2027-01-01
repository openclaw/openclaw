import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../../packages/normalization-core/src/timeout-defaults.js";
import { clearLiveCatalogCacheForTests } from "../../plugin-sdk/provider-catalog-live-runtime.js";
import * as guardRuntime from "../../plugin-sdk/ssrf-runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import { withProviderCatalogDiscoveryBudget } from "../provider-catalog-expiry.js";
import type { ProviderCatalogContext, ProviderPlugin } from "../types.js";

const modelId = "nvidia/catalog-fixture-chat";
const keyAuth = { apiKey: "fixture-key", discoveryApiKey: "fixture-discovery" };
const oauth = {
  apiKey: "fixture-marker",
  discoveryApiKey: "fixture-oauth",
  profileId: "fixture-profile",
  mode: "oauth",
  source: "profile",
} as const;
const inventory = {
  data: [
    {
      id: modelId,
      object: "model",
      pricing: {},
      capabilities: ["tools"],
      model_spec: { name: "Fixture" },
    },
  ],
};
const featured = {
  "featured-models": [
    { model: modelId, "model-name": "Fixture", context: 8192, "max-output": 1024 },
  ],
};

describe.each([
  ["kilocode", "model-discovery", 5_000],
  ["nvidia", "featured-model-discovery", 10_000],
  ["venice", "model-discovery", 10_000],
  ["stencil", "model-discovery", 10_000],
] as const)("%s catalog timeout", (providerId, operation, fallback) => {
  const key = `plugin.${providerId}.${operation}`;
  let provider: ProviderPlugin;

  beforeAll(async () => {
    const { default: plugin } = await loadBundledPluginFacade<{
      default: Parameters<typeof registerSingleProviderPlugin>[0];
    }>({ pluginId: providerId, artifactBasename: "index.ts" });
    provider = await registerSingleProviderPlugin(plugin);
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    clearLiveCatalogCacheForTests();
  });
  afterEach(() => {
    clearLiveCatalogCacheForTests();
    setRuntimeTimeoutDefaults(undefined);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function context(caller?: number): ProviderCatalogContext {
    return {
      config: caller === undefined ? {} : { timeouts: { [key]: caller } },
      env: {},
      resolveProviderApiKey: () => keyAuth,
      resolveProviderAuth: () => oauth,
    };
  }

  function transport() {
    const allowances: Array<number | undefined> = [];
    const inventoryAllowances: Array<number | undefined> = [];
    const auth: Array<string | null> = [];
    vi.spyOn(guardRuntime, "fetchWithSsrFGuard").mockImplementation(
      async ({ url, timeoutMs, init }) => {
        const isFeatured = url.endsWith("/featured-models.json");
        if (!isFeatured && !url.endsWith("/models")) {
          throw new Error("Unexpected catalog URL");
        }
        auth.push(new Headers(init?.headers).get("authorization"));
        if (providerId === "nvidia" && !isFeatured) {
          inventoryAllowances.push(timeoutMs);
        } else {
          allowances.push(timeoutMs);
          const delay = 2_000;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, Math.min(timeoutMs ?? 0, delay));
          });
          if (!timeoutMs || timeoutMs < delay) {
            throw new Error("Synthetic list exceeded its deadline");
          }
        }
        return {
          response: Response.json(isFeatured ? featured : inventory),
          finalUrl: url,
          release: async () => {},
        };
      },
    );
    return { allowances, inventoryAllowances, auth };
  }

  const ready = {
    provider: {
      apiKey: providerId === "stencil" ? oauth.apiKey : keyAuth.apiKey,
      models: expect.arrayContaining([expect.objectContaining({ id: modelId })]),
    },
    outcomes: [expect.objectContaining({ status: "ready" })],
  };
  const unavailable = {
    providers: {},
    outcomes: [expect.objectContaining({ status: "unavailable" })],
  };

  it.each([
    ["longer", 1_000, 30_000, 30_000, true],
    ["shorter", 30_000, 1_000, 1_000, false],
    ["omitted", 1_000, undefined, fallback, true],
    ["invalid", 1_000, -1, fallback, true],
    ["invalid zero", 1_000, 0, fallback, true],
    ["unconfigured", undefined, undefined, fallback, true],
  ] as const)(
    "honors the caller setting (%s)",
    async (_label, published, caller, allowance, completes) => {
      setRuntimeTimeoutDefaults(published === undefined ? undefined : { [key]: published });
      const observed = transport();
      const pending = provider.catalog!.run(context(caller));
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toMatchObject(completes ? ready : unavailable);
      expect(observed.allowances).toEqual([allowance]);
      expect(observed.inventoryAllowances).toEqual(providerId === "nvidia" ? [5_000] : []);
      expect(observed.auth).toEqual(
        providerId === "nvidia"
          ? [null, null]
          : [providerId === "stencil" ? "Bearer fixture-oauth" : null],
      );
    },
  );

  it.each([
    ["remaining parent", 2_000, 500, undefined, [1_500]],
    ["explicit provider cap", 60_000, 0, 750, [750]],
    ["explicit zero", 60_000, 0, 0, []],
    ["expired parent", 0, 0, undefined, []],
  ] as const)("respects the %s", async (_label, parent, elapsed, cap, allowances) => {
    const observed = transport();
    const pending = withProviderCatalogDiscoveryBudget(
      parent,
      async () => {
        vi.advanceTimersByTime(elapsed);
        return provider.catalog!.run(context(30_000));
      },
      cap === undefined ? undefined : { [providerId]: cap },
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toMatchObject(unavailable);
    expect(observed.allowances).toEqual(allowances);
    if (providerId === "nvidia") {
      expect(observed.inventoryAllowances).toEqual(allowances);
    }
  });

  it.each([false, true])(
    "isolates pending callers and reuses completed rows (long first: %s)",
    async (longFirst) => {
      const observed = transport();
      const first = provider.catalog!.run(context(longFirst ? 30_000 : 1_000));
      const second = provider.catalog!.run(context(longFirst ? 1_000 : 30_000));
      const [short, long] = longFirst ? [second, first] : [first, second];
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(short).resolves.toMatchObject(unavailable);
      await expect(long).resolves.toMatchObject(ready);
      expect(observed.allowances.toSorted((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1_000, 30_000]);
      const subsequent = provider.catalog!.run(context(750));
      await vi.advanceTimersByTimeAsync(750);
      const cacheable = providerId !== "kilocode";
      await expect(subsequent).resolves.toMatchObject(cacheable ? ready : unavailable);
      expect(observed.allowances).toHaveLength(cacheable ? 2 : 3);
      expect(observed.inventoryAllowances).toEqual(providerId === "nvidia" ? [5_000] : []);
    },
  );

  it("keeps offline and unauthenticated paths off the transport", async () => {
    const observed = transport();
    const noAuth = () => ({ apiKey: undefined, mode: "none", source: "none" }) as const;
    const ctx = {
      ...context(30_000),
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: noAuth,
    };
    await expect(provider.catalog!.run(ctx)).resolves.toBeNull();
    if (providerId === "venice") {
      expect(provider.staticCatalog).toBeUndefined();
    } else {
      await expect(provider.staticCatalog!.run(ctx)).resolves.toMatchObject({
        provider: { models: expect.any(Array) },
      });
    }
    if (providerId !== "stencil") {
      const resolveProviderApiKey = vi.fn(() => keyAuth);
      await expect(
        provider.catalog!.run({
          ...ctx,
          resolveProviderApiKey,
          providerIds: ["different-provider"],
        }),
      ).resolves.toBeNull();
      expect(resolveProviderApiKey).not.toHaveBeenCalled();
    }
    expect(observed.auth).toEqual([]);
  });
});
