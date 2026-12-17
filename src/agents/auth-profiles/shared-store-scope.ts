import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { captureAuthProfileCredentialAuthority } from "../../state/user-model-account-authority.js";
import { resolveSharedAuthStoreOwnershipAsync } from "./path-resolve.async.js";
import { resolveSharedAuthStoreOwnership } from "./path-resolve.js";
import { resolveAuthProfilePortability } from "./portability.js";
import {
  createEmptyAuthProfileStore,
  pruneAuthProfileStoreReferences,
} from "./runtime-snapshot-owner.js";
import { loadPersistedAuthProfileStoreFromRows, readSharedAuthProfileRows } from "./sqlite-read.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

export async function prepareScopedSharedAuthProfileStore(env: NodeJS.ProcessEnv): Promise<{
  sharedStore: AuthProfileStore | undefined;
  assertCurrent: () => void;
}> {
  const context = captureOpenClawStateWorkerContext({ env });
  const ownership = await resolveSharedAuthStoreOwnershipAsync(context);
  let sharedStore: AuthProfileStore | undefined;
  if (ownership.location === "state-db") {
    sharedStore =
      loadPersistedAuthProfileStoreFromRows(
        await readSharedAuthProfileRows(context),
        context.admission.databasePath,
      ) ?? createEmptyAuthProfileStore();
    sharedStore.profiles = Object.fromEntries(
      Object.entries(sharedStore.profiles).filter(
        ([, credential]) =>
          resolveAuthProfilePortability(credential).reason === "portable-static-credential",
      ),
    );
    pruneAuthProfileStoreReferences(sharedStore, new Set(Object.keys(sharedStore.profiles)));
  }
  return {
    sharedStore,
    assertCurrent() {
      context.admission.assertCurrent();
      context.maintenanceScope?.assertAdmission();
      if (resolveSharedAuthStoreOwnership(env).location !== ownership.location) {
        throw new Error(
          "Shared auth store ownership changed during scope preparation; retry the operation.",
        );
      }
    },
  };
}

export async function prepareScopedSharedAuthProfileCredentialRead(
  env: NodeJS.ProcessEnv,
  profileId: string,
): Promise<() => AuthProfileCredential | undefined> {
  const context = captureOpenClawStateWorkerContext({ env });
  const authority = captureAuthProfileCredentialAuthority(
    context,
    {
      identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
      databasePath: context.admission.databasePath,
    },
    profileId,
  );
  const store = loadPersistedAuthProfileStoreFromRows(
    await readSharedAuthProfileRows(context),
    context.admission.databasePath,
  );
  authority.observe(store?.profiles[profileId]);
  return () => {
    const credential = authority.readCurrentCredential();
    return credential &&
      resolveAuthProfilePortability(credential).reason === "portable-static-credential"
      ? credential
      : undefined;
  };
}
