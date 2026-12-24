import { beforeEach, expect, it, vi } from "vitest";
import "../test-utils/prepare-compiled-subprocesses.js";

const loadSurface = vi.hoisted(() => vi.fn());
const mocks = vi.hoisted(() => ({
  createEmbeddingProvider: vi.fn().mockResolvedValue({ provider: { id: "openai" } }),
}));

vi.mock("./facade-loader.js", async () => {
  const actual = await vi.importActual<typeof import("./facade-loader.js")>("./facade-loader.js");
  return {
    ...actual,
    loadBundledPluginPublicSurfaceModuleSyncCore: loadSurface,
  };
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockClear();
  }
  loadSurface.mockReset().mockImplementation(({ artifactBasename }) => {
    if (artifactBasename === "runtime-api.js") {
      return mocks;
    }
    throw new Error(`unexpected artifact ${String(artifactBasename)}`);
  });
});

it("keeps the bundled memory facade cold until a helper is used", async () => {
  const module = await import("./memory-core-bundled-runtime.js");

  expect(loadSurface).not.toHaveBeenCalled();
  await module.createEmbeddingProvider({} as never);
  expect(loadSurface).toHaveBeenCalledWith({
    dirName: "memory-core",
    artifactBasename: "runtime-api.js",
  });
  expect(mocks.createEmbeddingProvider).toHaveBeenCalledWith({
    acquireLocalService: expect.any(Function),
  });
});
