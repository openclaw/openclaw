import { readConfigFileSnapshot } from "../config/config.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";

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
