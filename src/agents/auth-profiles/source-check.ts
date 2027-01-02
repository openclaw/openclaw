import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { evaluateStoredCredentialEligibility } from "./credential-state.js";
import {
  hasLegacyAuthProfileCredentialSource,
  hasLegacyAuthProfileCredentialSourceAsync,
} from "./legacy-source-diagnostic.js";
import { resolveSharedAuthStoreOwnershipAsync } from "./path-resolve.async.js";
import { resolveSharedAuthStorePath } from "./path-resolve.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./path-resolve.native.js";
import { coercePersistedAuthProfileStore } from "./persisted.js";
import { withAuthProfileReaderCleanup } from "./reader-cleanup.js";
import {
  getRuntimeAuthProfileStoreSnapshotCore,
  hasAnyRuntimeAuthProfileStoreSource,
  hasRuntimeAuthProfileStoreSource,
} from "./runtime-snapshots.js";
import { resolveSharedMainAuthAgentDir } from "./shared-main-dir.js";
import { prepareAgentAuthProfileRowsRead, readSharedAuthProfileRows } from "./sqlite-read.js";
import {
  inspectPersistedAuthProfileStoreRaw,
  readPersistedAuthProfileStateRaw,
  resolveAuthProfileDatabasePath,
} from "./sqlite.js";
import type { AuthProfileRowRead, AuthProfileStore } from "./types.js";

function storeHasProviderProfile(
  store: AuthProfileStore | null,
  provider: string,
  profileIds?: readonly string[],
): boolean {
  const profiles = store?.profiles;
  if (!profiles) {
    return false;
  }
  const expected = normalizeLowercaseStringOrEmpty(provider);
  const credentials =
    profileIds?.map((profileId) => profiles[profileId]) ?? Object.values(profiles);
  return credentials.some(
    (credential) =>
      credential !== undefined &&
      normalizeLowercaseStringOrEmpty(credential.provider) === expected &&
      evaluateStoredCredentialEligibility({ credential }).eligible,
  );
}

function canonicalStoreOwnsProviderRoute(
  agentDir: string | undefined,
  provider: string,
  profileIds?: readonly string[],
): boolean {
  const inspection = inspectPersistedAuthProfileStoreRaw(agentDir);
  if (inspection.status === "missing") {
    return false;
  }
  const store =
    inspection.status === "readable" ? coercePersistedAuthProfileStore(inspection.raw) : null;
  return !store || storeHasProviderProfile(store, provider, profileIds);
}

export function hasAnyAuthProfileStoreSource(agentDir?: string): boolean {
  prepareSharedAuthStoreOwnershipForNative();
  if (hasLocalAuthProfileStoreSource(agentDir) || hasAnyRuntimeAuthProfileStoreSource(agentDir)) {
    return true;
  }

  const authPath = agentDir
    ? resolveAuthProfileDatabasePath(agentDir)
    : resolveSharedAuthStorePath();
  const mainAuthPath = resolveSharedAuthStorePath();
  return Boolean(
    agentDir &&
    authPath !== mainAuthPath &&
    (hasLegacyAuthProfileCredentialSource(undefined) ||
      inspectPersistedAuthProfileStoreRaw(undefined).status !== "missing" ||
      readPersistedAuthProfileStateRaw(undefined)),
  );
}

export async function hasAnyAuthProfileStoreSourceAsync(
  agentDir?: string,
  cohort?: { agentId: string; reader: SessionEntryCohortReader },
): Promise<boolean> {
  const reader = cohort?.reader;
  const env = cloneEnvWithPlatformSemantics(process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const localPath = agentDir ? resolveAuthProfileDatabasePath(agentDir) : undefined;
  const localDir = localPath ? path.dirname(localPath) : undefined;
  if (localDir && hasRuntimeAuthProfileStoreSource(localDir, env)) {
    return true;
  }
  const context = captureOpenClawStateWorkerContext({ env });
  const assertRootCurrent = () => {
    context.maintenanceScope?.assertAdmission();
    context.admission.assertCurrent();
  };
  const localLegacy = localDir && (await hasLegacyAuthProfileCredentialSourceAsync(localDir, env));
  assertRootCurrent();
  if (localLegacy) {
    return true;
  }
  const legacySharedPath = resolveAuthProfileDatabasePath(resolveSharedMainAuthAgentDir(env));
  const paths = [...new Set([legacySharedPath, ...(localPath ? [localPath] : [])])];
  let cohortPath =
    reader &&
    path.resolve(resolveStateDir(reader.database.env)) === path.resolve(resolveStateDir(env))
      ? paths.find(
          (databasePath) => path.resolve(databasePath) === path.resolve(reader.database.path),
        )
      : undefined;
  if (cohortPath && cohort?.agentId !== reader?.database.agentId) {
    cohortPath = undefined;
  }
  const readers = new Map(
    await Promise.all(
      paths
        .filter((databasePath) => databasePath !== cohortPath)
        .map(
          async (databasePath) =>
            [
              databasePath,
              await prepareAgentAuthProfileRowsRead({
                databasePath,
                env,
              }),
            ] as const,
        ),
    ),
  );
  const usedReaders = new Set<Awaited<ReturnType<typeof prepareAgentAuthProfileRowsRead>>>();
  let usedShared = false;
  let assertCohortGeneration: (() => void) | undefined;
  const hasSource = (rows: AuthProfileRowRead): boolean =>
    rows.store.status !== "missing" ||
    (rows.state.status === "readable" && Boolean(rows.state.raw));
  const readAgentSource = async (databasePath: string): Promise<boolean> => {
    if (reader && databasePath === cohortPath) {
      return reader.withRead(
        { sessionKeys: [reader.sessionKey], snapshotFields: [], includeAuthProfileSource: true },
        assertRootCurrent,
        (read, _assertCurrent, assertGenerationCurrent) => {
          if (typeof read.authProfileSource !== "boolean") {
            throw new Error("Session cohort returned no auth source presence");
          }
          assertCohortGeneration = assertGenerationCurrent;
          return read.authProfileSource;
        },
      );
    }
    const source = readers.get(databasePath)!;
    usedReaders.add(source);
    return hasSource(await source.read());
  };
  const readSource = async () => {
    if (localPath && (await readAgentSource(localPath))) {
      return true;
    }
    usedShared = true;
    const ownership = await resolveSharedAuthStoreOwnershipAsync(context);
    if (
      (localDir && hasRuntimeAuthProfileStoreSource(localDir, env)) ||
      hasRuntimeAuthProfileStoreSource(undefined, env)
    ) {
      return true;
    }
    const sharedPath =
      ownership.location === "state-db" ? context.admission.databasePath : legacySharedPath;
    if (localPath === sharedPath) {
      return false;
    }
    if (await hasLegacyAuthProfileCredentialSourceAsync(undefined, env)) {
      return true;
    }
    return ownership.location === "state-db"
      ? hasSource(await readSharedAuthProfileRows(context))
      : readAgentSource(sharedPath);
  };
  const result = await withAuthProfileReaderCleanup(readSource, readers.values(), {
    read: "Auth source read failed",
    cleanup: "Auth source reader cleanup failed",
  });
  for (const source of usedReaders) {
    source.assertCurrent();
  }
  if (usedShared || assertCohortGeneration) {
    assertRootCurrent();
  }
  assertCohortGeneration?.();
  return result;
}

export async function hasLocalAuthProfileStoreSourceAsync(agentDir: string): Promise<boolean> {
  const env = cloneEnvWithPlatformSemantics(process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  if (
    hasRuntimeAuthProfileStoreSource(agentDir, env) ||
    (await hasLegacyAuthProfileCredentialSourceAsync(agentDir, env))
  ) {
    return true;
  }
  const databasePath = resolveAuthProfileDatabasePath(agentDir);
  const source = await prepareAgentAuthProfileRowsRead({
    databasePath,
    env,
  });
  return withAuthProfileReaderCleanup(
    async () => {
      const rows = await source.read();
      source.assertCurrent();
      return (
        rows.store.status !== "missing" ||
        (rows.state.status === "readable" && Boolean(rows.state.raw))
      );
    },
    [source],
    { read: "Local auth source read failed", cleanup: "Local auth source cleanup failed" },
  );
}

export function hasLocalAuthProfileStoreSource(agentDir?: string): boolean {
  prepareSharedAuthStoreOwnershipForNative();
  return (
    hasRuntimeAuthProfileStoreSource(agentDir) ||
    hasLegacyAuthProfileCredentialSource(agentDir) ||
    inspectPersistedAuthProfileStoreRaw(agentDir).status !== "missing" ||
    Boolean(readPersistedAuthProfileStateRaw(agentDir))
  );
}

type AuthProfileSourceForProviderOptions = {
  profileIds?: readonly string[];
};

export function hasAuthProfileStoreSourceForProvider(
  provider: string,
  agentDir?: string,
  options?: AuthProfileSourceForProviderOptions,
): boolean {
  if (!normalizeLowercaseStringOrEmpty(provider)) {
    return false;
  }
  const profileIds = options?.profileIds;
  if (profileIds?.length === 0) {
    return false;
  }
  prepareSharedAuthStoreOwnershipForNative();
  const ownsProvider = (ownerAgentDir: string | undefined) =>
    storeHasProviderProfile(
      coercePersistedAuthProfileStore(getRuntimeAuthProfileStoreSnapshotCore(ownerAgentDir)),
      provider,
      profileIds,
    ) ||
    hasLegacyAuthProfileCredentialSource(ownerAgentDir) ||
    canonicalStoreOwnsProviderRoute(ownerAgentDir, provider, profileIds);
  return ownsProvider(agentDir) || (Boolean(agentDir) && ownsProvider(undefined));
}
