import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DegradedSecretOwner } from "./runtime-degraded-state.js";

export type PreparedConfigSecrets = {
  sourceConfig: OpenClawConfig;
  config: OpenClawConfig;
  degradedOwners?: DegradedSecretOwner[];
  execProviderEnvKeys?: ReadonlyMap<string, readonly string[]>;
};
