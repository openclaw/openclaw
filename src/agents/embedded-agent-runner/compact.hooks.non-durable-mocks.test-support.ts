import { vi } from "vitest";

/** Mocks the runtime modules that the non-durable compaction fixture replaces. */
export function mockNonDurableCompactionRuntime(getModelRegistryRuntime: () => unknown): void {
  vi.doMock("../sessions/model-registry-runtime.js", async () => ({
    ...(await vi.importActual<typeof import("../sessions/model-registry-runtime.js")>(
      "../sessions/model-registry-runtime.js",
    )),
    getModelRegistryRuntime,
  }));
}
