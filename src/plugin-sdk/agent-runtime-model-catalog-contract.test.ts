import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  loadCatalog: vi.fn(),
}));
const entries = [{ provider: "test", id: "selected", name: "Selected" }];

vi.mock("../agents/prepared-model-catalog.js", () => ({
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  refreshExpiredPreparedModelCatalog: (...args: unknown[]) => mocks.getSnapshot(...args),
  readPreparedModelCatalog: (...args: unknown[]) => mocks.loadCatalog(...args),
}));

import {
  getPreparedModelCatalogSnapshot,
  loadPreparedModelCatalog,
  resolveThinkingDefaultWithRuntimeCatalog,
} from "openclaw/plugin-sdk/agent-runtime";

beforeEach(() => {
  mocks.getSnapshot.mockReset().mockReturnValue({ entries, routeVariants: [] });
  mocks.loadCatalog.mockReset().mockResolvedValue(entries);
});

it("uses the shipped thinking catalog callback", async () => {
  const readCatalog = vi.fn(async () => []);

  await expect(
    resolveThinkingDefaultWithRuntimeCatalog({
      cfg: { agents: { defaults: { thinkingDefault: "low" } } },
      provider: "example",
      model: "example-model",
      loadModelCatalog: readCatalog,
    }),
  ).resolves.toBe("low");
  expect(readCatalog).toHaveBeenCalledOnce();
});

it("preserves explicit readOnly:true in the SDK loader", async () => {
  const options = { config: {}, readOnly: true };
  await expect(loadPreparedModelCatalog(options)).resolves.toBe(entries);
  expect(mocks.loadCatalog).toHaveBeenCalledExactlyOnceWith(options);
});

it("keeps snapshot reads nonblocking", () => {
  expect(getPreparedModelCatalogSnapshot()?.entries ?? []).toEqual(entries);
  expect(mocks.loadCatalog).not.toHaveBeenCalled();
});
