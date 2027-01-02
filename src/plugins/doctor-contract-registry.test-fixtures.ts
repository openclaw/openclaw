import { vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import type { PluginDoctorConfigContracts } from "./doctor-contract-registry.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";

export function clearPluginDoctorContractRegistryCache(): void {
  clearPluginMetadataLifecycleCaches();
}

export function createPluginDoctorConfigContractsFixture(
  overrides: Partial<PluginDoctorConfigContracts> = {},
): PluginDoctorConfigContracts {
  return {
    legacyConfigRules: () => [],
    providerRenames: [],
    isDeferred: () => false,
    applyCompatibilityMigrations: (config) => ({ config, changes: [] }),
    ...overrides,
  };
}

function parseDoctorContractWarnings(calls: readonly unknown[][]): string[] {
  return calls.flatMap(([value]) => {
    const text = String(value).trim();
    if (!text) {
      return [];
    }
    try {
      const record: unknown = JSON.parse(text);
      if (
        typeof record === "object" &&
        record !== null &&
        "level" in record &&
        "subsystem" in record &&
        "message" in record &&
        record.level === "warn" &&
        record.subsystem === "plugins/doctor-contracts" &&
        typeof record.message === "string"
      ) {
        return [record.message];
      }
    } catch {}
    return [];
  });
}

function startDoctorContractWarningCapture() {
  setLoggerOverride({ level: "silent", consoleLevel: "warn", consoleStyle: "json" });
  const consoleSink = loggingState.rawConsole ?? console;
  const warnSpy = vi.spyOn(consoleSink, "warn").mockImplementation(() => undefined);
  return {
    warnings: () => parseDoctorContractWarnings(warnSpy.mock.calls),
    restore: () => {
      warnSpy.mockRestore();
      setLoggerOverride(null);
      resetLogger();
    },
  };
}

export function captureDoctorContractWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  const capture = startDoctorContractWarningCapture();
  try {
    const result = run();
    return { result, warnings: capture.warnings() };
  } finally {
    capture.restore();
  }
}

export async function captureDoctorContractWarningsAsync<T>(
  run: () => Promise<T>,
): Promise<{ result: T; warnings: string[] }> {
  const capture = startDoctorContractWarningCapture();
  try {
    const result = await run();
    return { result, warnings: capture.warnings() };
  } finally {
    capture.restore();
  }
}
