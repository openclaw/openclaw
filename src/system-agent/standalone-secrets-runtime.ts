import { readConfigFileSnapshot } from "../config/config.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";

/**
 * Publish resolved config secrets for a standalone setup command, so its inference checks see
 * the provider keys turns use: setup reads route credentials only from a published,
 * source-matched snapshot. A process that already published config refs (a Gateway) keeps its
 * snapshot. Publishing is best effort: if preparation fails (for example a fail-closed
 * gateway.auth ref that only the service environment resolves), nothing is published and the
 * checks behave as before, reporting a missing key only when the route needs one.
 */
export async function activateStandaloneSetupSecrets(): Promise<void> {
  if (getActiveSecretsRuntimeConfigSnapshot()?.configRefsPrepared) {
    return;
  }
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.exists || !snapshot.valid) {
    return;
  }
  const secretsRuntime = await import("../secrets/runtime.js");
  let prepared: Awaited<ReturnType<typeof secretsRuntime.prepareSecretsRuntimeSnapshot>>;
  try {
    prepared = await secretsRuntime.prepareSecretsRuntimeSnapshot({
      config: snapshot.runtimeConfig ?? snapshot.config,
      allowUnavailableSecretOwners: true,
    });
  } catch {
    return;
  }
  secretsRuntime.activateSecretsRuntimeSnapshotWithSource(prepared, snapshot.sourceConfig);
}
