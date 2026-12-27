import type { OwnedRuntimeAuthProfileStoreSnapshotEntry } from "../agents/auth-profiles/runtime-snapshots.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import type { SecretOwnerRefState } from "./runtime-degraded-state.js";
import type { PreparedConfigSecrets } from "./runtime-preflight.js";
import type { SecretResolverWarning } from "./runtime-shared.js";
import type { RuntimeWebToolsMetadata } from "./runtime-web-tools.types.js";

export type PreparedSecretsRuntimeSnapshot = PreparedConfigSecrets & {
  authStores: OwnedRuntimeAuthProfileStoreSnapshotEntry[];
  authStoreCredentialsRevision: number;
  authStoreSnapshotsRevision: number;
  warnings: SecretResolverWarning[];
  secretOwners?: SecretOwnerRefState[];
  webTools: RuntimeWebToolsMetadata;
};

export function cloneSecretsRuntimeSnapshot(
  snapshot: PreparedSecretsRuntimeSnapshot,
  authStores: PreparedSecretsRuntimeSnapshot["authStores"],
): PreparedSecretsRuntimeSnapshot {
  return {
    sourceConfig: cloneConfigWithResolutionFacts(snapshot.sourceConfig),
    config: cloneConfigWithResolutionFacts(snapshot.config),
    authStores,
    authStoreCredentialsRevision: snapshot.authStoreCredentialsRevision,
    authStoreSnapshotsRevision: snapshot.authStoreSnapshotsRevision,
    warnings: snapshot.warnings.map((warning) => ({ ...warning })),
    degradedOwners: structuredClone(snapshot.degradedOwners ?? []),
    secretOwners: structuredClone(snapshot.secretOwners ?? []),
    ...(snapshot.execProviderEnvKeys
      ? { execProviderEnvKeys: structuredClone(snapshot.execProviderEnvKeys) }
      : {}),
    webTools: structuredClone(snapshot.webTools),
  };
}
