/** Runtime auth reads compose worker-prepared facts through the store's captured host scope. */
import path from "node:path";
import type { Result } from "@openclaw/normalization-core/result";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  AuthProfileCredentialPublicationPendingError,
  captureAuthProfileCredentialAuthority,
} from "../../state/user-model-account-authority.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import type {
  ExternalCliOverlayOptions,
  WithPreparedExternalAuthProfiles,
} from "./external-auth.js";
import { observeAuthProfileLegacySources } from "./file-state.js";
import {
  assertAuthProfileMigrationStateAtDatabasePath,
  prepareAuthProfileMigrationCandidates,
} from "./legacy-source-diagnostic.js";
import { resolveLegacyAuthProfileSourceCandidates } from "./legacy-source-files.js";
import { getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath } from "./mutation-lineage.js";
import { resolveSharedAuthStoreOwnershipAsync } from "./path-resolve.async.js";
import { resolveSharedAuthStorePath as resolveSharedAuthPath } from "./path-resolve.js";
import { readAuthProfileRowsReceipt } from "./persisted-rows-receipt.js";
import { materializePreparedPersonalAuthProfile } from "./personal-profiles.js";
import { withAuthProfileReaderCleanup } from "./reader-cleanup.js";
import type {
  LoadAuthProfileStoreOptions,
  PreparedAuthProfileStoreReads,
} from "./runtime-read.types.js";
import { readAuthProfileStoreInWorker } from "./runtime-read.worker.js";
import {
  captureAuthProfileStoreScope,
  getScopedAuthProfileEnv,
  getScopedSharedAuthStore,
  getWorkerAuthProfileWrites,
  isEnvOnlyAuthProfileRuntime,
  resolveRuntimeAuthProfileAgentDir,
} from "./runtime-scope.js";
import { createEmptyAuthProfileStore } from "./runtime-snapshot-owner.js";
import { resolveSharedMainAuthAgentDir } from "./shared-main-dir.js";
import { prepareScopedSharedAuthProfileCredentialRead } from "./shared-store-scope.js";
import {
  loadPersistedAuthProfileStoreFromRows,
  prepareAgentAuthProfileRowsRead,
  readAuthProfileSources,
  readSharedAuthProfileRows,
  readUserModelAuthProfileAsync,
} from "./sqlite-read.js";
import { resolveAuthProfileDatabasePath as resolveAgentAuthPath } from "./sqlite.js";
import type { AuthProfileReadSource } from "./store.worker-contract.js";
import type { AuthProfileStore, AuthProfileRowRead } from "./types.js";

export type {
  AuthProfileReadOwner,
  LoadAuthProfileStoreOptions,
  PreparedAuthProfileStoreReads,
} from "./runtime-read.types.js";

export function resolveRuntimeAuthProfileLoadOptions(
  options?: LoadAuthProfileStoreOptions,
): LoadAuthProfileStoreOptions | undefined {
  const inheritedAuthDir = resolveRuntimeAuthProfileAgentDir();
  return inheritedAuthDir === undefined ? options : { ...options, inheritedAuthDir };
}

export function resolveExternalCliOverlayOptions(
  options: LoadAuthProfileStoreOptions | undefined,
): ExternalCliOverlayOptions {
  const discovery = options?.externalCli;
  const config = discovery?.config ?? options?.config;
  if (discovery?.mode === "none") {
    return {
      allowKeychainPrompt: false,
      ...(config ? { config } : {}),
      externalCliProviderIds: [],
      externalCliProfileIds: [],
    };
  }
  const allowKeychainPrompt = discovery?.allowKeychainPrompt ?? options?.allowKeychainPrompt;
  const providerIds = !discovery
    ? options?.externalCliProviderIds
    : discovery.mode === "scoped"
      ? discovery.providerIds
      : undefined;
  const profileIds = !discovery
    ? options?.externalCliProfileIds
    : discovery.mode === "scoped"
      ? discovery.profileIds
      : undefined;
  return {
    ...(allowKeychainPrompt !== undefined ? { allowKeychainPrompt } : {}),
    ...(config ? { config } : {}),
    ...(providerIds ? { externalCliProviderIds: providerIds } : {}),
    ...(profileIds ? { externalCliProfileIds: profileIds } : {}),
  };
}

type RuntimeReadHost = {
  loadAuthProfileStoreForAgent: (
    agentDir?: string,
    options?: LoadAuthProfileStoreOptions,
    env?: NodeJS.ProcessEnv,
    preparedRows?: AuthProfileRowRead,
  ) => AuthProfileStore;
  loadRuntimeAuthProfileStore: (
    agentDir?: string,
    options?: LoadAuthProfileStoreOptions,
    env?: NodeJS.ProcessEnv,
    readPreparedStore?: (databasePath: string) => AuthProfileStore,
  ) => AuthProfileStore;
  withPreparedExternalAuthProfiles: WithPreparedExternalAuthProfiles;
};

type AsyncAuthProfileStoreOptions = Omit<
  LoadAuthProfileStoreOptions,
  "database" | "onReadOwner" | "onReadSource" | "syncExternalCli"
>;

type AuthProfileRowsReader = Pick<
  Awaited<ReturnType<typeof prepareAgentAuthProfileRowsRead>>,
  "read" | "assertCurrent"
>;

function captureReadOptions(
  options: LoadAuthProfileStoreOptions | undefined,
): LoadAuthProfileStoreOptions {
  const discovery = options?.externalCli;
  return {
    ...options,
    readOnly: true,
    externalCli:
      discovery?.mode === "scoped"
        ? {
            ...discovery,
            ...(discovery.providerIds ? { providerIds: [...discovery.providerIds] } : {}),
            ...(discovery.profileIds ? { profileIds: [...discovery.profileIds] } : {}),
          }
        : discovery,
    ...(options?.externalCliProviderIds
      ? { externalCliProviderIds: [...options.externalCliProviderIds] }
      : {}),
    ...(options?.externalCliProfileIds
      ? { externalCliProfileIds: [...options.externalCliProfileIds] }
      : {}),
  };
}

/** Bind to the canonical store scope; this reader owns no mutable runtime or lifecycle state. */
export function createAuthProfileStoreRuntimeReader({
  loadAuthProfileStoreForAgent,
  loadRuntimeAuthProfileStore,
  withPreparedExternalAuthProfiles,
}: RuntimeReadHost) {
  /** Capture sources once; the store owner decides which persisted facts it needs. */
  function withPreparedAuthProfileStoreReads(
    agentDir: string | undefined,
    options: AsyncAuthProfileStoreOptions | undefined,
    consume?: undefined,
    suppliedEnv?: NodeJS.ProcessEnv,
  ): Promise<AuthProfileStore>;
  function withPreparedAuthProfileStoreReads<T>(
    agentDir: string | undefined,
    options: AsyncAuthProfileStoreOptions | undefined,
    consume: (reads: PreparedAuthProfileStoreReads) => Promise<T>,
    suppliedEnv?: NodeJS.ProcessEnv,
    effect?: boolean,
  ): Promise<T>;
  async function withPreparedAuthProfileStoreReads<T>(
    agentDir: string | undefined,
    options: AsyncAuthProfileStoreOptions | undefined,
    consume?: (reads: PreparedAuthProfileStoreReads) => Promise<T>,
    suppliedEnv?: NodeJS.ProcessEnv,
    effect = false,
  ): Promise<T | AuthProfileStore> {
    const scope = captureAuthProfileStoreScope();
    const env = cloneEnvWithPlatformSemantics(
      getScopedAuthProfileEnv() ?? suppliedEnv ?? process.env,
    );
    env.OPENCLAW_STATE_DIR = resolveStateDir(env);
    const selectedDir = resolveRuntimeAuthProfileAgentDir(agentDir);
    const effectiveAgentDir = selectedDir
      ? path.dirname(resolveAgentAuthPath(selectedDir))
      : undefined;
    const selectedAgentPath = effectiveAgentDir
      ? resolveAgentAuthPath(effectiveAgentDir)
      : undefined;
    const scopedOptions = resolveRuntimeAuthProfileLoadOptions(options);
    const inheritedDir = scopedOptions?.inheritedAuthDir;
    const inheritedAuthDir = inheritedDir
      ? path.dirname(resolveAgentAuthPath(inheritedDir))
      : undefined;
    const capturedOptions = captureReadOptions({
      ...scopedOptions,
      inheritedAuthDir,
    });
    const worker = getWorkerAuthProfileWrites();
    if (worker) {
      return readAuthProfileStoreInWorker(
        {
          worker,
          env,
          effectiveAgentDir,
          options: capturedOptions,
          scope,
          loadAuthProfileStoreForAgent,
          loadRuntimeAuthProfileStore,
        },
        consume,
      );
    }
    const profileId = capturedOptions.profileId;
    const personalProfileId =
      !scope.isolated && profileId && isUserModelAuthProfileId(profileId) ? profileId : undefined;
    const needsSharedStore = !effectiveAgentDir || !inheritedAuthDir;
    let sharedContext: ReturnType<typeof captureOpenClawStateWorkerContext> | undefined;
    let sharedPreparationFailure: { error: unknown } | undefined;
    try {
      if (needsSharedStore || personalProfileId || effect) {
        sharedContext = captureOpenClawStateWorkerContext({ env });
      }
    } catch (error) {
      // Capture now, but preserve selected-store refusal before an inherited-owner failure.
      sharedPreparationFailure = { error };
    }
    const legacySharedPath = resolveAgentAuthPath(resolveSharedMainAuthAgentDir(env));
    const agentReads = new Map(
      await Promise.all(
        [
          ...new Set([
            ...(needsSharedStore ? [legacySharedPath] : []),
            ...(effectiveAgentDir ? [resolveAgentAuthPath(effectiveAgentDir)] : []),
            ...(effectiveAgentDir && inheritedAuthDir
              ? [resolveAgentAuthPath(inheritedAuthDir)]
              : []),
          ]),
        ].map(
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
    // Each source captures revocation before its cold filesystem admission yields.
    const credentialProfileId =
      profileId && !isUserModelAuthProfileId(profileId) ? profileId : undefined;
    const credentialAuthorities = new Map(
      credentialProfileId || effect
        ? [...agentReads].map(([databasePath, reader]) => {
            let authority: Result<ReturnType<typeof reader.captureCredentialAuthority>, unknown>;
            try {
              authority = {
                ok: true,
                value: reader.captureCredentialAuthority(credentialProfileId),
              };
            } catch (error) {
              authority = { ok: false, error };
            }
            return [databasePath, authority] as const;
          })
        : [],
    );
    if ((credentialProfileId || effect) && sharedContext) {
      credentialAuthorities.set(sharedContext.admission.databasePath, {
        ok: true,
        value: captureAuthProfileCredentialAuthority(
          sharedContext,
          {
            identity: `${sharedContext.admission.identity.key}:${sharedContext.admission.identity.birthtime ?? ""}`,
            databasePath: sharedContext.admission.databasePath,
          },
          credentialProfileId,
        ),
      });
    }
    const inCapturedScope = <Value>(run: () => Value): Value =>
      scope.run(effectiveAgentDir, env, run);
    const rowsByPath = new Map<string, AuthProfileRowRead>();
    const stores = new Map<string, Result<AuthProfileStore, unknown>>();
    const effectSources = new Map<string, { receipt: object; revision: number }>();
    let active = true;
    let accepting = true;
    const assertAccepting = () => {
      if (!accepting) {
        throw new Error("Auth profile read scope is no longer accepting reads");
      }
    };
    let sharedContextUsed = false;
    const readOwners: Array<{
      databasePath: string;
      options: LoadAuthProfileStoreOptions;
      closeObservation?: () => void;
    }> = [];
    const rowReaders = new Map<string, AuthProfileRowsReader>();
    const readOwner = async (
      ownerAgentDir: string | undefined,
      databasePath: string,
      reader: AuthProfileRowsReader,
      requestOptions: LoadAuthProfileStoreOptions,
    ) => {
      const demand: (typeof readOwners)[number] = { databasePath, options: requestOptions };
      readOwners.push(demand);
      assertAuthProfileMigrationStateAtDatabasePath(
        databasePath,
        requestOptions.migrationProvider,
        requestOptions.config,
        requestOptions.deferScopedMigrationRefusals,
      );
      const candidates = resolveLegacyAuthProfileSourceCandidates({ agentDir: ownerAgentDir, env });
      const preparedReader = rowReaders.get(databasePath) ?? reader;
      rowReaders.set(databasePath, preparedReader);
      const capturedAuthority = credentialAuthorities.get(databasePath);
      if (capturedAuthority && !capturedAuthority.ok) {
        throw capturedAuthority.error;
      }
      const credentialAuthority = capturedAuthority?.value;
      const rows = rowsByPath.get(databasePath) ?? (await preparedReader.read());
      preparedReader.assertCurrent();
      const persisted = loadPersistedAuthProfileStoreFromRows(rows, databasePath);
      const hasCredentials = Object.keys(persisted?.profiles ?? {}).length > 0;
      demand.closeObservation = observeAuthProfileLegacySources(
        candidates.map((source) => source.path),
        (sourcePresence, isCurrent) =>
          prepareAuthProfileMigrationCandidates({
            databasePath,
            candidates,
            hasCredentials,
            sourcePresence,
            assertCurrent: () => {
              if (!isCurrent()) {
                return false;
              }
              try {
                preparedReader.assertCurrent();
                return undefined;
              } catch {
                return false;
              }
            },
          }),
      );
      await prepareAuthProfileMigrationCandidates({
        databasePath,
        candidates,
        hasCredentials,
        assertCurrent: preparedReader.assertCurrent,
      });
      rowsByPath.set(databasePath, rows);
      const store = inCapturedScope(() =>
        loadAuthProfileStoreForAgent(
          ownerAgentDir,
          {
            ...requestOptions,
            onReadOwner: requestOptions.onReadOwner
              ? (owner) =>
                  requestOptions.onReadOwner?.({
                    ...owner,
                    readCurrentCredential: credentialAuthority?.readCurrentCredential,
                  })
              : undefined,
          },
          env,
          rows,
        ),
      );
      if (credentialAuthority && credentialProfileId) {
        credentialAuthority.observe(persisted?.profiles[credentialProfileId]);
      }
      stores.set(databasePath, { ok: true, value: store });
      return store;
    };
    const assertCurrent = () => {
      if (!active) {
        throw new Error("Auth profile read scope is no longer active");
      }
      if (sharedContextUsed) {
        sharedContext?.maintenanceScope?.assertAdmission();
        sharedContext?.admission.assertCurrent();
      }
      for (const reader of rowReaders.values()) {
        reader.assertCurrent();
      }
      for (const [databasePath, source] of effectSources) {
        const authority = credentialAuthorities.get(databasePath);
        if (authority?.ok) {
          authority.value?.assertCurrent();
        }
        if (
          source.receipt !== readAuthProfileRowsReceipt(databasePath) ||
          source.revision !== getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath)
        ) {
          throw new Error("Auth profile store changed before the effect");
        }
      }
      for (const demand of readOwners) {
        assertAuthProfileMigrationStateAtDatabasePath(
          demand.databasePath,
          demand.options.migrationProvider,
          demand.options.config,
          demand.options.deferScopedMigrationRefusals,
        );
      }
    };
    const sharedPath = async () => {
      assertAccepting();
      if (sharedPreparationFailure) {
        throw sharedPreparationFailure.error;
      }
      if (!sharedContext || !needsSharedStore) {
        throw new Error("Auth profile read requested an uncaptured shared owner");
      }
      sharedContextUsed = true;
      sharedContext.maintenanceScope?.assertAdmission();
      sharedContext.admission.assertCurrent();
      await resolveSharedAuthStoreOwnershipAsync(sharedContext);
      assertAccepting();
      sharedContext.maintenanceScope?.assertAdmission();
      sharedContext.admission.assertCurrent();
      return resolveSharedAuthPath(env);
    };
    const readStore: PreparedAuthProfileStoreReads["readStore"] = async (
      ownerAgentDir,
      requestOptions,
    ) => {
      assertAccepting();
      assertCurrent();
      const resolvedDir = inCapturedScope(() => resolveRuntimeAuthProfileAgentDir(ownerAgentDir));
      const directory = resolvedDir ? path.dirname(resolveAgentAuthPath(resolvedDir)) : undefined;
      const scopedRequest = inCapturedScope(() =>
        resolveRuntimeAuthProfileLoadOptions(requestOptions),
      );
      const requestedOptions = captureReadOptions(scopedRequest);
      let databasePath: string;
      let reader: AuthProfileRowsReader | undefined;
      if (directory) {
        databasePath = resolveAgentAuthPath(directory);
        reader = agentReads.get(databasePath);
      } else {
        databasePath = await sharedPath();
        const context = sharedContext!;
        reader =
          databasePath === context.admission.databasePath
            ? {
                read: () => readSharedAuthProfileRows(context),
                assertCurrent: () => context.admission.assertCurrent(),
              }
            : agentReads.get(databasePath);
      }
      if (!reader) {
        throw new Error("Auth profile read requested an uncaptured database owner");
      }
      assertAccepting();
      const store = await readOwner(directory, databasePath, reader, requestedOptions);
      assertAccepting();
      assertCurrent();
      return store;
    };
    const materializePersonalProfile = async (store: AuthProfileStore) => {
      if (!personalProfileId) {
        return store;
      }
      if (sharedPreparationFailure) {
        throw sharedPreparationFailure.error;
      }
      const personalProfile = await readUserModelAuthProfileAsync(
        personalProfileId,
        sharedContext!,
      );
      assertCurrent();
      return materializePreparedPersonalAuthProfile(store, personalProfileId, personalProfile);
    };
    const loadPrepared = async (fresh = false) => {
      assertAccepting();
      assertCurrent();
      if (fresh) {
        rowsByPath.clear();
        stores.clear();
        for (const demand of readOwners) {
          demand.closeObservation?.();
        }
        readOwners.length = 0;
        effectSources.clear();
      }
      if (selectedAgentPath && !fresh) {
        await readOwner(
          effectiveAgentDir,
          selectedAgentPath,
          agentReads.get(selectedAgentPath)!,
          capturedOptions,
        );
      }
      if (needsSharedStore && sharedPreparationFailure) {
        throw sharedPreparationFailure.error;
      }
      const sharedOwnership = needsSharedStore
        ? await resolveSharedAuthStoreOwnershipAsync(sharedContext!)
        : undefined;
      sharedContextUsed = needsSharedStore || personalProfileId !== undefined || fresh;
      const selectedSharedPath = sharedOwnership ? resolveSharedAuthPath(env) : undefined;
      const requestedPath = selectedAgentPath ?? selectedSharedPath!;
      const inheritedPath = inheritedAuthDir
        ? resolveAgentAuthPath(inheritedAuthDir)
        : selectedSharedPath!;
      const paths = [...new Set([requestedPath, ...(effectiveAgentDir ? [inheritedPath] : [])])];
      if (fresh) {
        if (!sharedContext) {
          throw new Error("Auth profile disclosure requires a live shared-state owner");
        }
        const sources = paths.map((databasePath): AuthProfileReadSource => {
          effectSources.set(databasePath, {
            receipt: readAuthProfileRowsReceipt(databasePath),
            revision: getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(databasePath),
          });
          if (databasePath === selectedSharedPath && sharedOwnership?.location === "state-db") {
            return { kind: "shared-state", databasePath };
          }
          const reader = agentReads.get(databasePath)!;
          rowReaders.set(databasePath, reader);
          return reader.source;
        });
        const operation = readAuthProfileSources(sharedContext, sources, { assertCurrent });
        for (const source of sources) {
          if (source.kind === "agent") {
            void agentReads.get(source.databasePath)!.track(operation);
          }
        }
        const rows = await operation;
        if (!rows) {
          throw new Error("Auth profile disclosure requires a live shared-state owner");
        }
        for (const [databasePath, value] of rows) {
          rowsByPath.set(databasePath, value);
        }
      }
      for (const databasePath of paths) {
        if (stores.has(databasePath)) {
          continue;
        }
        try {
          await readOwner(
            databasePath === requestedPath ? effectiveAgentDir : inheritedAuthDir,
            databasePath,
            databasePath === selectedSharedPath && sharedOwnership?.location === "state-db"
              ? {
                  read: () => readSharedAuthProfileRows(sharedContext!),
                  assertCurrent: () => sharedContext!.admission.assertCurrent(),
                }
              : agentReads.get(databasePath)!,
            capturedOptions,
          );
        } catch (error) {
          if (databasePath === requestedPath) {
            throw error;
          }
          // Composition applies the current inherited-owner refusal policy to this read's failure.
          stores.set(databasePath, { ok: false, error });
        }
      }
      assertCurrent();
      const load = () =>
        loadRuntimeAuthProfileStore(
          effectiveAgentDir,
          { ...capturedOptions, profileId: undefined },
          env,
          (databasePath) => {
            const prepared = stores.get(databasePath);
            if (!prepared) {
              throw new Error("Auth profile read changed its prepared database owner");
            }
            if (!prepared.ok) {
              throw prepared.error;
            }
            return prepared.value;
          },
        );
      return withPreparedExternalAuthProfiles(
        { config: resolveExternalCliOverlayOptions(capturedOptions).config, env },
        async () => {
          assertCurrent();
          return materializePersonalProfile(inCapturedScope(load));
        },
      );
    };
    try {
      const value = await withAuthProfileReaderCleanup(
        async () => {
          try {
            return await (consume
              ? consume({
                  effectiveAgentDir,
                  env,
                  options: capturedOptions,
                  sharedPath,
                  runInCapturedScope: (operation) => {
                    if (!accepting) {
                      throw new Error("Auth profile read scope is no longer active");
                    }
                    return inCapturedScope(operation);
                  },
                  readStore,
                  assertCurrent,
                  materializePersonalProfile,
                  readFreshStore: () => loadPrepared(true),
                })
              : loadPrepared());
          } finally {
            accepting = false;
          }
        },
        agentReads.values(),
        {
          read: "Auth profile runtime read failed",
          cleanup: "Auth profile reader cleanup failed",
        },
      );
      if (!effect) {
        assertCurrent();
      }
      return value;
    } finally {
      active = false;
      for (const demand of readOwners) {
        demand.closeObservation?.();
      }
    }
  }

  /** Read persisted facts off-thread; scoped overlays and live setup selection stay on the host. */
  async function loadAuthProfileStoreForRuntimeAsync(
    agentDir?: string,
    options?: AsyncAuthProfileStoreOptions,
    env?: NodeJS.ProcessEnv,
  ): Promise<AuthProfileStore> {
    if (isEnvOnlyAuthProfileRuntime()) {
      return createEmptyAuthProfileStore();
    }
    return withPreparedAuthProfileStoreReads(agentDir, options, undefined, env);
  }

  /** Retain admitted sources for fresh worker reads and zero-SQL checks at an external effect. */
  function withAuthProfileStoreAtEffect<T>(
    agentDir: string | undefined,
    options: AsyncAuthProfileStoreOptions,
    consume: (reader: {
      read: () => Promise<AuthProfileStore>;
      assertCurrent: () => void;
    }) => Promise<T>,
  ): Promise<T> {
    return withPreparedAuthProfileStoreReads(
      agentDir,
      options,
      (reads) => consume({ read: reads.readFreshStore, assertCurrent: reads.assertCurrent }),
      undefined,
      true,
    );
  }

  /** @deprecated Use loadAuthProfileStoreForRuntimeAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release. */
  function loadAuthProfileStoreForRuntime(
    agentDir?: string,
    options?: Omit<LoadAuthProfileStoreOptions, "onReadSource">,
    env?: NodeJS.ProcessEnv,
  ): AuthProfileStore {
    warnPluginSdkDeprecation({
      family: "auth-profiles",
      method: "loadAuthProfileStoreForRuntime",
      replacement: "loadAuthProfileStoreForRuntimeAsync",
    });
    return loadRuntimeAuthProfileStore(agentDir, options, env);
  }

  /** Retain credential ownership after the temporary worker-read scope is disposed. */
  async function prepareAuthProfileCredentialRead(params: {
    agentDir?: string;
    profileId: string;
    store: AuthProfileStore;
  }): Promise<(() => AuthProfileStore["profiles"][string] | undefined) | null> {
    // Catalog workers return published facts; only the host retains authority for effects.
    if (isEnvOnlyAuthProfileRuntime() || getWorkerAuthProfileWrites()) {
      return null;
    }
    return withPreparedAuthProfileStoreReads(
      params.agentDir,
      { readOnly: true, profileId: params.profileId },
      async (reads) => {
        let requestedPath: string | undefined;
        const prepare = async (agentDir: string | undefined) => {
          let readCurrent: AuthProfileReadOwner["readCurrentCredential"];
          await reads.readStore(agentDir, {
            ...reads.options,
            onReadOwner: (owner) => {
              requestedPath ??= owner.databasePath;
              readCurrent = owner.readCurrentCredential;
            },
          });
          if (!readCurrent) {
            throw new Error("Auth profile credential authority was not prepared");
          }
          return readCurrent;
        };
        const requested = await prepare(reads.effectiveAgentDir);
        const scopedSharedStore = reads.runInCapturedScope(getScopedSharedAuthStore);
        let inherited: typeof requested | undefined;
        if (scopedSharedStore) {
          inherited = await prepareScopedSharedAuthProfileCredentialRead(
            reads.env,
            params.profileId,
          );
        } else if (reads.effectiveAgentDir) {
          const inheritedAgentDir = reads.options.inheritedAuthDir;
          const inheritedPath = inheritedAgentDir
            ? resolveAgentAuthPath(inheritedAgentDir)
            : await reads.sharedPath();
          if (requestedPath !== inheritedPath) {
            inherited = await prepare(inheritedAgentDir);
          }
        }
        // Keep the absent local dependency: a later local insert shadows shared credentials.
        const readCurrent = () => requested() ?? inherited?.();
        for (;;) {
          try {
            return readCurrent() ||
              params.store.runtimePersistedProfileIds?.includes(params.profileId)
              ? readCurrent
              : null;
          } catch (error) {
            if (!(error instanceof AuthProfileCredentialPublicationPendingError)) {
              throw error;
            }
            await error.waitUntilCurrent();
          }
        }
      },
    );
  }

  return {
    loadAuthProfileStoreForRuntime,
    loadAuthProfileStoreForRuntimeAsync,
    withAuthProfileStoreAtEffect,
    withPreparedAuthProfileStoreReads,
    prepareAuthProfileCredentialRead,
  };
}
