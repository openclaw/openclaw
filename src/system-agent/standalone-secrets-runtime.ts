import { readConfigFileSnapshot } from "../config/config.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";

/**
 * Publish resolved secrets for a standalone setup command, as Gateway startup does, so setup's
 * inference check sees the provider keys turns use. Setup reads route credentials only from a
 * published, source-matched snapshot. An unavailable unrelated owner is isolated, not fatal.
 * A running owner's snapshot (Gateway) is already published and is never replaced here.
 */
export async function activateStandaloneSetupSecrets(): Promise<void> {
  if (getActiveSecretsRuntimeConfigSnapshot()) {
    return;
  }
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.exists || !snapshot.valid) {
    return;
  }
  const secretsRuntime = await import("../secrets/runtime.js");
  secretsRuntime.activateSecretsRuntimeSnapshotWithSource(
    await secretsRuntime.prepareSecretsRuntimeSnapshot({
      config: snapshot.runtimeConfig ?? snapshot.config,
      allowUnavailableSecretOwners: true,
    }),
    snapshot.sourceConfig,
  );
}
