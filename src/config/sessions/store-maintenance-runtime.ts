import { getRuntimeConfig } from "../config.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import type { SessionMaintenanceConfig } from "../types.base.js";
import {
  resolveMaintenanceConfigFromInput,
  type ResolvedSessionMaintenanceConfig,
} from "./store-maintenance.js";

export function resolveMaintenanceConfig(): ResolvedSessionMaintenanceConfig {
  let maintenance: SessionMaintenanceConfig | undefined;
  try {
    maintenance = getRuntimeConfig().session?.maintenance;
  } catch {}
  return resolveMaintenanceConfigFromInput(maintenance);
}

export function captureMaintenanceConfigAsyncReader(assertCallerCurrent: () => void) {
  const read = captureRuntimeConfigAsyncReader({ assertCurrent: assertCallerCurrent });
  return Object.assign(
    async () => {
      let maintenance: SessionMaintenanceConfig | undefined;
      try {
        maintenance = (await read()).session?.maintenance;
      } catch {}
      read.assertCurrent();
      return resolveMaintenanceConfigFromInput(maintenance);
    },
    { assertCurrent: read.assertCurrent },
  );
}
