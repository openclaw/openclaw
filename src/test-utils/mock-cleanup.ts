import { vi } from "vitest";

export function restoreMocksAndEnvs(): void {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
}

export function restoreTimersAndMocks(): void {
  vi.useRealTimers();
  vi.restoreAllMocks();
}

export function restoreMocksAndTimers(): void {
  vi.restoreAllMocks();
  vi.useRealTimers();
}

export function restoreMocksAndGlobals(): void {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

export function unstubEnvsAndRestoreMocks(): void {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
}

export function clearAndRestoreTimers(): void {
  vi.clearAllTimers();
  vi.useRealTimers();
}

export function restoreAndResetMocks(): void {
  vi.restoreAllMocks();
  vi.resetAllMocks();
}

export function restoreTimersAndEnvs(): void {
  vi.useRealTimers();
  vi.unstubAllEnvs();
}

export function unstubGlobalsAndEnvs(): void {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}

export function restoreTimersMocksAndEnvs(): void {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
}

export function restoreAndClearMocks(): void {
  vi.restoreAllMocks();
  vi.clearAllMocks();
}
