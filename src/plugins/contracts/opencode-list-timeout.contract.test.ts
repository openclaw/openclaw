import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../../packages/normalization-core/src/timeout-defaults.js";
import { createTestRuntime } from "../../commands/test-runtime-config-helpers.js";
import { clearLiveCatalogCacheForTests } from "../../plugin-sdk/provider-catalog-live-runtime.js";
import * as guardRuntime from "../../plugin-sdk/ssrf-runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
import { createTestWizardPrompter } from "../../test-utils/plugin-setup-wizard.js";
import { withProviderCatalogDiscoveryBudget } from "../provider-catalog-expiry.js";
import type { ProviderPlugin } from "../types.js";

const metadataKey = "plugin-sdk.provider-catalog-live-acquisition-internal";
const modelId = "catalog-fixture-chat";
const credential = { apiKey: "fixture", discoveryApiKey: "fixture" };
const noAuth = () => ({ apiKey: undefined, mode: "none", source: "none" }) as const;
const response = (url: string, body: unknown) => ({
  response: Response.json(body),
  finalUrl: url,
  release: async () => {},
});

describe.each(["opencode", "opencode-go"])("%s account model discovery", (providerId) => {
  const listKey = `plugin.${providerId}.model-discovery`;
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

  function catalog(listMs?: number, metadataMs = 9_000) {
    return provider.catalog!.run({
      config: {
        timeouts: {
          [metadataKey]: metadataMs,
          ...(listMs === undefined ? {} : { [listKey]: listMs }),
        },
      },
      env: {},
      resolveProviderApiKey: () => credential,
      resolveProviderAuth: noAuth,
    });
  }

  function transport() {
    const metadata: number[] = [];
    const lists: number[] = [];
    vi.spyOn(guardRuntime, "fetchWithSsrFGuard").mockImplementation(async ({ url, timeoutMs }) => {
      if (url.endsWith("/api.json")) {
        metadata.push(timeoutMs!);
        return response(url, {
          [providerId]: {
            id: providerId,
            npm: "@ai-sdk/openai-compatible",
            models: {
              [modelId]: {
                id: modelId,
                name: "From metadata",
                limit: { context: 32_000, output: 4_000 },
                modalities: { input: ["text"], output: ["text"] },
              },
            },
          },
        });
      }
      if (!url.endsWith("/models")) {
        throw new Error(`unexpected URL: ${url}`);
      }
      lists.push(timeoutMs!);
      const latency = 2_000;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(timeoutMs!, latency));
      });
      if (!timeoutMs || timeoutMs < latency) {
        throw new Error("synthetic listing exceeded its request deadline");
      }
      return response(url, { data: [{ id: modelId, object: "model" }] });
    });
    return { metadata, lists };
  }

  it.each([
    ["longer caller", 1_000, 30_000, 30_000, true],
    ["shorter caller", 30_000, 1_000, 1_000, false],
    ["omitted list setting", 1_000, undefined, 5_000, true],
    ["invalid list setting", 1_000, -1, 5_000, true],
    ["unconfigured default", undefined, undefined, 5_000, true],
    ["zero is not a named setting", 1_000, 0, 5_000, true],
  ] as const)(
    "uses the %s independently of metadata",
    async (_name, runtime, caller, budget, ready) => {
      setRuntimeTimeoutDefaults({
        ...(runtime === undefined ? {} : { [listKey]: runtime }),
        [metadataKey]: 1_000,
      });
      const observed = transport();
      const pending = catalog(caller);
      await vi.advanceTimersByTimeAsync(2_000);
      const result = await pending;
      expect(result).toMatchObject(
        ready
          ? {
              provider: { models: [{ id: modelId, name: "From metadata" }] },
              outcomes: [{ status: "ready" }],
            }
          : { providers: {}, outcomes: [{ status: "unavailable" }] },
      );
      expect(observed).toEqual({ metadata: [9_000], lists: [budget] });
    },
  );

  it.each([
    ["remaining parent", 2_000, 500, undefined, [1_500], [1_500]],
    ["explicit provider cap", 60_000, 0, 750, [9_000], [750]],
    ["explicit provider zero", 60_000, 0, 0, [9_000], []],
    ["expired parent", 0, 0, undefined, [], []],
  ] as const)(
    "honors the %s before sending",
    async (_name, parent, elapsed, perProvider, metadata, lists) => {
      const observed = transport();
      const pending = withProviderCatalogDiscoveryBudget(
        parent,
        async () => {
          vi.advanceTimersByTime(elapsed);
          return await catalog(30_000);
        },
        perProvider === undefined ? undefined : { [providerId]: perProvider },
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toMatchObject({
        providers: {},
        outcomes: [{ status: "unavailable" }],
      });
      expect(observed).toEqual({ metadata, lists });
    },
  );

  it.each([false, true])(
    "isolates pending lists for the same account and reuses completed rows (long first: %s)",
    async (longFirst) => {
      setRuntimeTimeoutDefaults({ [listKey]: 1_000 });
      const observed = transport();
      const first = catalog(longFirst ? 30_000 : 1_000);
      const second = catalog(longFirst ? 1_000 : 30_000);
      const [short, long] = longFirst ? [second, first] : [first, second];
      await vi.advanceTimersByTimeAsync(0);
      const pendingLists = [...observed.lists];
      await vi.advanceTimersByTimeAsync(2_000);
      expect(observed.metadata).toEqual([9_000]);
      expect(pendingLists.toSorted((a, b) => a - b)).toEqual([1_000, 30_000]);
      await expect(short).resolves.toMatchObject({
        providers: {},
        outcomes: [{ status: "unavailable" }],
      });
      const ready = {
        provider: { models: [{ id: modelId, name: "From metadata" }] },
        outcomes: [{ status: "ready" }],
      };
      await expect(long).resolves.toMatchObject(ready);
      const cached = catalog(750);
      await vi.advanceTimersByTimeAsync(750);
      await expect(cached).resolves.toMatchObject(ready);
      expect(observed.lists).toHaveLength(2);
      expect(observed.metadata).toHaveLength(1);
    },
  );
  it.each(["api_key", "device_code"] as const)(
    "uses the %s setup caller's list deadline",
    async (kind) => {
      setRuntimeTimeoutDefaults({ [listKey]: 1_000 });
      const polling = Promise.withResolvers<void>();
      const listTimeouts: number[] = [];
      vi.spyOn(guardRuntime, "fetchWithSsrFGuard").mockImplementation(
        async ({ url, timeoutMs }) => {
          if (url.endsWith("/device/code")) {
            return response(url, {
              device_code: "fixture-device",
              user_code: "ABCD",
              verification_uri: "/console/device",
              expires_in: 600,
              interval: 1,
            });
          }
          if (url.endsWith("/device/token")) {
            return response(url, {
              access_token: "fixture",
              refresh_token: "fixture-refresh",
              expires_in: 3600,
            });
          }
          if (!url.endsWith("/models")) {
            throw new Error(`unexpected URL: ${url}`);
          }
          listTimeouts.push(timeoutMs!);
          if (timeoutMs! < 2_000) {
            throw new Error("synthetic listing exceeded its request deadline");
          }
          return response(url, { data: [] });
        },
      );
      const auth = provider.auth.find((method) => method.kind === kind)!;
      const result = auth.run({
        config: { timeouts: { [listKey]: 30_000 } },
        env: {},
        runtime: createTestRuntime(),
        opts: { tokenProvider: providerId, token: "fixture" },
        prompter: createTestWizardPrompter({
          progress: () => {
            polling.resolve();
            return { update: vi.fn(), stop: vi.fn() };
          },
        }),
        isRemote: true,
        openUrl: vi.fn(),
        oauth: { createVpsAwareHandlers: vi.fn() },
      });
      await Promise.all([
        expect(result).resolves.not.toHaveProperty("defaultModel"),
        kind === "device_code" && polling.promise.then(() => vi.advanceTimersByTimeAsync(1_000)),
      ]);
      expect(listTimeouts).toEqual([30_000]);
    },
  );
});
