import { vi } from "vitest";

export function restoreMocksAndEnvs(): void {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
}
