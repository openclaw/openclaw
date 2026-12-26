import { beforeEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../shared/deferred.js";
import {
  listWebSearchProvidersAsync,
  prepareWebSearchConfiguration,
  runWebSearch,
} from "./runtime.js";

const discovery = vi.hoisted(() => ({ prepare: vi.fn(), providers: vi.fn(async () => []) }));

// mock-isolation: Control discovery preparation ordering without opening machine state.
vi.mock("../plugins/bundled-discovery-state.js", () => ({
  prepareBundledDiscoveryMode: discovery.prepare,
  readBundledDiscoveryModeMemoized: () => undefined,
}));
// mock-isolation: Discovery ordering uses fixture providers without initializing the plugin loader.
vi.mock("../plugins/web-search-providers.runtime.js", () => ({
  resolvePluginWebSearchProvidersAsync: discovery.providers,
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it("prepares persisted discovery policy before selecting runtime providers", async () => {
  const ready = createDeferredCore<() => void>();
  discovery.prepare.mockReturnValueOnce(ready.promise);
  const pending = listWebSearchProvidersAsync({ config: {} });
  expect(discovery.prepare).toHaveBeenCalledOnce();
  expect(discovery.providers).not.toHaveBeenCalled();
  ready.resolve(() => {});
  await expect(pending).resolves.toEqual([]);
  expect(discovery.providers).toHaveBeenCalledExactlyOnceWith({ config: {} });

  discovery.providers.mockClear();
  await expect(
    listWebSearchProvidersAsync({ config: {}, includeUnloadedCandidates: true }),
  ).resolves.toEqual([]);
  expect(discovery.providers).toHaveBeenCalledExactlyOnceWith({
    config: {},
    includeUnloadedCandidates: true,
  });
});

it("uses the same async discovery scope for a cold search, listing and configuration", async () => {
  const config = {};
  const entered = createDeferredCore();
  const release = createDeferredCore();
  discovery.providers.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return [];
  });

  const search = runWebSearch({ config, args: { query: "overlap" } });
  try {
    await Promise.race([entered.promise, search]);
    const [listed, configured] = await Promise.all([
      listWebSearchProvidersAsync({ config }),
      prepareWebSearchConfiguration({ config, authStore: { version: 1, profiles: {} } }),
    ]);
    expect(listed).toEqual([]);
    expect(configured).toBe(false);
    expect(discovery.providers.mock.calls).toEqual([[{ config }], [{ config }], [{ config }]]);
  } finally {
    release.resolve();
    await expect(search).rejects.toThrow("web_search is disabled or no provider is available.");
  }
});
