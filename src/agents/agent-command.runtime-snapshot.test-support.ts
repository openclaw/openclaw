import { vi } from "vitest";

export function createMutableRuntimeSnapshotMock(params: {
  getRuntimeConfigSnapshot: () => unknown;
  hashRuntimeConfigValue: typeof import("../config/runtime-snapshot.js").hashRuntimeConfigValue;
}) {
  return {
    ...params,
    getRuntimeConfigSnapshotMetadata: () => null,
    getRuntimeConfigSourceSnapshot: () => null,
    resolveRuntimeConfigCacheKey: (config: Parameters<typeof params.hashRuntimeConfigValue>[0]) =>
      `config:${params.hashRuntimeConfigValue(config)}`,
    registerRuntimeConfigSnapshotPreparer: vi.fn(),
    setRuntimeConfigSnapshot: vi.fn(),
  };
}
