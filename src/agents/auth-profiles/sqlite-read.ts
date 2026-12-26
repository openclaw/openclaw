import path from "node:path";
import { isMainThread, MessagePort } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Result } from "@openclaw/normalization-core/result";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import {
  getDatabaseEngineInput,
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../../infra/database-engine/context.js";
import { captureSqliteAuthSchema } from "../../infra/sqlite-readonly-auth-schema.js";
import { resolveSqliteInspectionSignal } from "../../infra/sqlite-readonly-worker-context.js";
import { runSqliteReadOnlyWorker } from "../../infra/sqlite-readonly-worker.js";
import { lendReusableSqliteSnapshot } from "../../infra/sqlite-snapshot-reuse.js";
import { getArtifactPreservingSqliteRead } from "../../infra/sqlite-snapshot-source.js";
import {
  assertDatabasePathIdentityAsync,
  inspectDatabasePathIdentity,
  type DatabasePathIdentity,
} from "../../infra/sqlite-worker-identity.js";
import { createSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import { isUpdateRehearsalPrivateDatabase } from "../../infra/update-rehearsal-paths.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { artifactPreservingReads } from "../../state/artifact-preserving-state-reads.js";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-open.js";
import {
  registerOpenClawAgentDatabaseAsyncResource,
  registerOpenClawAgentDatabaseReadCandidateResource,
} from "../../state/openclaw-agent-db-resources.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { registerOpenClawStateDatabaseAsyncResource } from "../../state/openclaw-state-db-cache.js";
import {
  executeExistingOpenClawStateRead,
  hasActiveOpenClawStateDatabaseReadSnapshot,
  isArtifactPreservingStateRead,
} from "../../state/openclaw-state-db-readonly.js";
import { readCustodiedDrainedSqliteSource } from "../../state/openclaw-state-maintenance-context.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { captureAuthProfileCredentialAuthority } from "../../state/user-model-account-authority.js";
import {
  registerUserModelAuthProfileSecrets,
  type PersonalCatalogProfiles,
  type PersonalCatalogSelection,
} from "../../state/user-model-accounts.js";
import { prepareAuthProfileAuthorizationRefresh } from "./authorization-observation.js";
import { captureAuthProfileFileIdentityAsync } from "./file-state.js";
import { getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath } from "./mutation-lineage.js";
import { readAuthProfileRowsReceipt } from "./persisted-rows-receipt.js";
import { mergePersistedAuthProfileState } from "./persisted.js";
import { runtimeAuthProfileRowsCache } from "./runtime-persisted-rows.js";
import { readAuthProfileRows } from "./sqlite-json.js";
import { resolveAuthProfileDatabaseOwnerIdAsync } from "./sqlite.js";
import { AuthProfileStoreUnreadableError } from "./store-unreadable-error.js";
import { receiveAuthProfileUpdateValue } from "./store-update-transfer.js";
import type { AuthProfileReadSource } from "./store.worker-contract.js";
import type {
  AuthProfileStore,
  AuthProfileRowRead,
  PersistedAuthProfileStoreInspection,
  UserModelAuthProfile,
} from "./types.js";

export function loadPersistedAuthProfileStoreFromRows(
  rows: AuthProfileRowRead,
  databasePath: string,
): AuthProfileStore | null {
  const store = mergePersistedAuthProfileState(
    rows.store.status === "readable" ? rows.store.raw : null,
    () => (rows.state.status === "readable" ? rows.state.raw : null),
  );
  if (!store && rows.store.status !== "missing") {
    throw new AuthProfileStoreUnreadableError(databasePath);
  }
  return store;
}

const missing: AuthProfileRowRead = {
  store: { status: "missing", reason: "database" },
  state: { status: "missing", reason: "database" },
  cacheable: false,
};

const unreadable: AuthProfileRowRead = {
  store: { status: "unreadable" },
  state: { status: "unreadable" },
  cacheable: false,
};

function isInspection(value: unknown): value is PersistedAuthProfileStoreInspection {
  return (
    isRecord(value) &&
    (value.status === "unreadable" ||
      (value.status === "readable" && Object.hasOwn(value, "raw")) ||
      (value.status === "missing" &&
        (value.reason === "database" || value.reason === "table" || value.reason === "row")))
  );
}

const inspectionRowFacts = new WeakMap<
  Exclude<ReturnType<typeof artifactPreservingReads.getStore>, false | undefined>,
  {
    closed: boolean;
    fact?: { sourceKey: string; identity: DatabasePathIdentity; rows: AuthProfileRowRead };
  }
>();

export async function prepareAgentAuthProfileRowsRead(options: {
  databasePath: string;
  databaseIdentity?: DatabasePathIdentity;
  agentId?: string;
  env: NodeJS.ProcessEnv;
  source?: "runtime" | "canonical";
}): Promise<{
  readonly agentId: string;
  identity: string | undefined;
  readonly databaseIdentity: DatabasePathIdentity | undefined;
  source: AuthProfileReadSource;
  captureCredentialAuthority: (
    profileId: string | undefined,
  ) => ReturnType<typeof captureAuthProfileCredentialAuthority> | undefined;
  read: (options?: { reuseInspection?: true }) => Promise<AuthProfileRowRead>;
  track: <T>(operation: Promise<T>) => Promise<T>;
  assertCurrent: () => void;
  dispose: () => Promise<void>;
}> {
  const databasePath = path.resolve(options.databasePath);
  const env = cloneEnvWithPlatformSemantics(options.env);
  const selection = getDatabaseEngineSelection();
  const postgres =
    selection?.effectiveEngines.agent === "postgres" ? selection.postgres : undefined;
  let captured: Result<OpenClawStateWorkerContext, unknown> = (() => {
    try {
      return {
        ok: true,
        value: captureOpenClawStateWorkerContext({ env }),
      };
    } catch (error) {
      return { ok: false, error };
    }
  })();
  const maintenance = captured.ok ? captured.value.maintenanceScope : undefined;
  const runMaintenanceRead =
    maintenance?.ownsSchemaMaintenance && selection && postgres
      ? <T>(read: () => T) =>
          maintenance.run(() =>
            withDatabaseEngineSelection(
              { ...selection, postgres: { ...postgres, readOnly: true } },
              read,
            ),
          )
      : undefined;
  const uncached =
    options.databaseIdentity !== undefined ||
    isArtifactPreservingStateRead() ||
    Boolean(maintenance);
  let fileState: Awaited<ReturnType<typeof captureAuthProfileFileIdentityAsync>> | undefined;
  let identity: DatabasePathIdentity | undefined;
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  let revoked = false;
  let closing: Promise<void> | undefined;
  let unregisterAgent: (() => void) | undefined;
  let unregisterCandidate: (() => void) | undefined;
  let unregisterRoot: (() => void) | undefined;
  const revoke = () => {
    revoked = true;
    controller.abort(new Error("Auth profile read owner was revoked"));
  };
  const assertCurrent = () => {
    if (revoked) {
      throw new Error("Auth profile read owner was revoked");
    }
    if (!captured.ok) {
      throw captured.error;
    }
    captured.value.admission.assertCurrent();
    captured.value.maintenanceScope?.assertAdmission();
    if (identity?.key.startsWith("file:")) {
      fileState?.assertCurrent();
    }
    if (!closed) {
      register();
    }
  };
  const dispose = (): Promise<void> => {
    closed = true;
    controller.abort(new Error("Auth profile read owner closed"));
    closing ??= (async () => {
      await Promise.allSettled(pending);
      unregisterRoot?.();
      unregisterAgent?.();
      unregisterCandidate?.();
    })().catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
  const register = () => {
    if (unregisterAgent || !captured.ok) {
      return;
    }
    const root = captured.value;
    const registerOwners = () => {
      unregisterAgent = registerOpenClawAgentDatabaseAsyncResource({
        agentId,
        path: databasePath,
        revoke,
        close: dispose,
      });
      try {
        unregisterRoot = registerOpenClawStateDatabaseAsyncResource({
          admission: root.admission,
          close: async () => {
            revoke();
            await dispose();
          },
        });
      } catch (error) {
        unregisterAgent();
        unregisterAgent = undefined;
        throw error;
      }
    };
    if (root.maintenanceScope) {
      root.maintenanceScope.run(registerOwners);
    } else {
      registerOwners();
    }
  };
  const readRows = async (): Promise<AuthProfileRowRead> => {
    assertCurrent();
    if (!identity) {
      return unreadable;
    }
    if (!identity.key.startsWith("file:")) {
      return missing;
    }
    const inspection = getArtifactPreservingSqliteRead(databasePath);
    if (inspection) {
      await assertDatabasePathIdentityAsync(databasePath, identity);
      assertCurrent();
    }
    const rows = postgres
      ? await readAgentAuthProfileRows(
          { path: databasePath, agentId, env },
          assertCurrent,
          controller.signal,
          runMaintenanceRead,
        )
      : await runSqliteReadOnlyWorker(inspection?.canonicalPath ?? databasePath, {
          mode: "auth-profile-rows",
          source: inspection ? "snapshot" : "canonical",
          expectedIdentity: inspection?.key ?? identity.key,
          expectedBirthtime: inspection ? inspection.birthtime : identity.birthtime,
          env,
          signal: controller.signal,
        });
    if (inspection) {
      await assertDatabasePathIdentityAsync(databasePath, identity);
    }
    resolveSqliteInspectionSignal(controller.signal)?.throwIfAborted();
    assertCurrent();
    if (!isInspection(rows.store) || !isInspection(rows.state)) {
      throw new Error("Auth profile reader returned invalid inspection rows");
    }
    return { store: rows.store, state: rows.state, cacheable: inspection ? false : rows.cacheable };
  };
  const readInspectionRows = async (): Promise<AuthProfileRowRead> => {
    const signal = resolveSqliteInspectionSignal(controller.signal) ?? controller.signal;
    signal.throwIfAborted();
    assertCurrent();
    const scope = artifactPreservingReads.getStore();
    if (
      !scope ||
      !identity?.key.startsWith("file:") ||
      getDatabaseEngineInput("agent") ||
      !isArtifactPreservingStateRead("agent", databasePath) ||
      isUpdateRehearsalPrivateDatabase(databasePath, process.env) ||
      readCustodiedDrainedSqliteSource(databasePath)
    ) {
      return readRows();
    }
    let cell = inspectionRowFacts.get(scope);
    if (!cell) {
      cell = { closed: false };
      inspectionRowFacts.set(scope, cell);
      const registeredCell = cell;
      scope.readers.add(() => {
        registeredCell.closed = true;
        registeredCell.fact = undefined;
      });
    }
    const assertInspectionCurrent = () => {
      signal.throwIfAborted();
      assertCurrent();
      if (cell.closed) {
        throw new Error("Auth profile inspection scope closed");
      }
    };
    assertInspectionCurrent();
    const sourceKey = JSON.stringify([
      databasePath,
      agentId,
      captured.ok && captured.value.admission.identity,
    ]);
    const fact = cell.fact;
    if (fact?.sourceKey === sourceKey) {
      if (
        identity.key !== fact.identity.key ||
        (fact.identity.birthtime !== undefined && identity.birthtime !== fact.identity.birthtime)
      ) {
        throw new Error("SQLite database file identity changed during inspection");
      }
      await assertDatabasePathIdentityAsync(databasePath, fact.identity);
      assertInspectionCurrent();
      return fact.rows;
    }
    await assertDatabasePathIdentityAsync(databasePath, identity);
    assertInspectionCurrent();
    const rows = await readRows();
    await assertDatabasePathIdentityAsync(databasePath, identity);
    assertInspectionCurrent();
    if (!cell.fact && rows.store.status !== "unreadable" && rows.state.status !== "unreadable") {
      cell.fact = { sourceKey, identity, rows: freezeJsonSnapshot(rows) };
    }
    return rows;
  };
  if (options.agentId === undefined) {
    try {
      unregisterCandidate = registerOpenClawAgentDatabaseReadCandidateResource({
        path: databasePath,
        revoke,
        close: dispose,
      });
    } catch (error) {
      captured = { ok: false, error };
    }
  }
  const agentId =
    options.agentId ??
    (await resolveAuthProfileDatabaseOwnerIdAsync(path.dirname(databasePath)).catch(
      async (error: unknown) => {
        await dispose();
        throw error;
      },
    ));
  try {
    assertCurrent();
  } catch (error) {
    captured = { ok: false, error };
  } finally {
    unregisterCandidate?.();
    unregisterCandidate = undefined;
  }
  if (captured.ok) {
    try {
      fileState = uncached ? undefined : await captureAuthProfileFileIdentityAsync(databasePath);
      identity =
        options.databaseIdentity ??
        (fileState ? fileState.identity : await inspectDatabasePathIdentity(databasePath));
    } catch {
      identity = undefined;
    }
  }
  const cachedReader =
    captured.ok &&
    !closed &&
    !revoked &&
    isMainThread &&
    !uncached &&
    !hasActiveOpenClawStateDatabaseReadSnapshot({ env })
      ? runtimeAuthProfileRowsCache.prepare(
          databasePath,
          {
            identity: identity && `${identity.key}:${identity.birthtime ?? ""}`,
            read: readRows,
            assertCurrent,
          },
          options.source,
        )
      : { read: readRows };
  const track = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation);
    void operation.finally(() => pending.delete(operation)).catch(() => undefined);
    return operation;
  };
  let source: AuthProfileReadSource | undefined;
  return {
    agentId,
    identity: identity && `${identity.key}:${identity.birthtime ?? ""}`,
    databaseIdentity: identity,
    get source() {
      return (source ??= {
        kind: "agent",
        databasePath,
        agentId,
        identity: identity?.key,
        schema:
          identity && !postgres ? captureSqliteAuthSchema(databasePath, identity.key) : undefined,
      });
    },
    captureCredentialAuthority(profileId) {
      if (!captured.ok) {
        throw captured.error;
      }
      return identity
        ? captureAuthProfileCredentialAuthority(
            captured.value,
            { identity: `${identity.key}:${identity.birthtime ?? ""}`, databasePath },
            profileId,
          )
        : undefined;
    },
    read: (readOptions) =>
      closed
        ? Promise.reject(new Error("Auth profile read owner closed"))
        : track(
            readOptions?.reuseInspection && !postgres && isArtifactPreservingStateRead("agent")
              ? readInspectionRows()
              : cachedReader.read(),
          ),
    track,
    assertCurrent,
    dispose,
  };
}

async function readAgentAuthProfileRows(
  options: { path: string; agentId: string; env: NodeJS.ProcessEnv },
  assertCurrent: () => void,
  signal: AbortSignal,
  runMaintenanceRead?: <T>(read: () => T) => T,
): Promise<AuthProfileRowRead> {
  if (runMaintenanceRead) {
    return runMaintenanceRead(() => {
      const result = withFreshOpenClawAgentDatabaseReadOnly(
        ({ db }) => readAuthProfileRows(db, options.path, "agent"),
        options,
        { snapshot: true },
      );
      return result.found ? result.value : missing;
    });
  }
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
  let rows: AuthProfileRowRead | undefined;
  try {
    const result = await execution.runExisting(
      {
        assertCurrent,
        createAdmission: (binding) => () => ({
          nativeLocations: binding.nativeLocations,
          admission: createSqliteWorkerOperationAdmission((request, grant) => {
            binding.authorize(request);
            assertCurrent();
            const publication = isRecord(request.facts) ? request.facts.publication : undefined;
            if (
              request.stage === "prepare" &&
              isRecord(publication) &&
              publication.kind === "auth-store-read"
            ) {
              rows = receiveAuthProfileReadRows(publication.port, rows);
            }
            if (!grant()) {
              throw new Error("Auth profile read authority expired");
            }
          }, binding.attachment),
        }),
      },
      async (scope) => {
        await scope.execute({ type: "authProfiles.read", input: undefined }, { signal });
        return true;
      },
    );
    assertCurrent();
    if (result && !rows) {
      throw new Error("Auth profile read completed without its rows");
    }
    return rows ?? missing;
  } finally {
    await execution.release();
  }
}

function receiveAuthProfileReadRows(
  port: unknown,
  previous: AuthProfileRowRead | undefined,
): AuthProfileRowRead {
  if (!(port instanceof MessagePort)) {
    throw new Error("Auth profile read returned no field transport");
  }
  try {
    if (previous) {
      throw new Error("Auth profile read requested an invalid field transfer");
    }
    return decodeAuthProfileReadRows(receiveAuthProfileUpdateValue(port));
  } finally {
    port.close();
  }
}

function decodeAuthProfileReadRows(value: unknown): AuthProfileRowRead {
  if (
    !isRecord(value) ||
    !isInspection(value.store) ||
    !isInspection(value.state) ||
    typeof value.cacheable !== "boolean"
  ) {
    throw new Error("Auth profile reader returned invalid inspection rows");
  }
  return { store: value.store, state: value.state, cacheable: value.cacheable };
}

export async function readSharedAuthProfileRows(
  context: OpenClawStateWorkerContext,
  artifactPreserving = isArtifactPreservingStateRead(),
  source: "runtime" | "canonical" = "runtime",
): Promise<AuthProfileRowRead> {
  const read = async () =>
    (
      await readAuthProfileSources(
        context,
        [{ kind: "shared-state", databasePath: context.admission.databasePath }],
        { artifactPreserving },
      )
    )?.get(context.admission.databasePath) ?? missing;
  if (
    !isMainThread ||
    artifactPreserving ||
    context.maintenanceScope ||
    hasActiveOpenClawStateDatabaseReadSnapshot({ env: context.environment })
  ) {
    return read();
  }
  return runtimeAuthProfileRowsCache
    .prepare(
      context.admission.databasePath,
      {
        identity: `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`,
        read,
        assertCurrent: () => context.admission.assertCurrent(),
      },
      source,
    )
    .read();
}

export async function readAuthProfileSources(
  context: OpenClawStateWorkerContext,
  sources: AuthProfileReadSource[],
  options: { artifactPreserving?: boolean; assertCurrent?: () => void } = {},
): Promise<Map<string, AuthProfileRowRead> | undefined> {
  let rows: Map<string, AuthProfileRowRead> | undefined;
  const assertCurrent = () => {
    context.admission.assertCurrent();
    context.maintenanceScope?.assertAdmission();
    options.assertCurrent?.();
  };
  const authorizationRefreshes =
    !options.artifactPreserving && isMainThread
      ? sources.flatMap((source) => {
          const apply = prepareAuthProfileAuthorizationRefresh(source.databasePath);
          return apply
            ? [
                {
                  databasePath: source.databasePath,
                  apply,
                  revision: getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(
                    source.databasePath,
                  ),
                  receipt: readAuthProfileRowsReceipt(source.databasePath),
                },
              ]
            : [];
        })
      : [];
  const lent =
    options.artifactPreserving && sources.some((source) => source.kind === "shared-state")
      ? lendReusableSqliteSnapshot(context.admission.databasePath)
      : undefined;
  const result = await runOpenClawStateWorkerOperation(
    context,
    async (scope) => {
      await scope.execute({
        type: "authProfiles.readSources",
        input: {
          artifactPreserving: options.artifactPreserving ?? false,
          sources,
          snapshot: lent?.image,
        },
      });
      return true;
    },
    {
      existingOnly: true,
      assertCurrent,
      createAdmission: () => ({
        nativeLocations: [
          ...new Set([
            context.admission.databasePath,
            ...sources.map((source) => source.databasePath),
          ]),
        ],
        admission: createSqliteWorkerOperationAdmission((request, grant) => {
          const facts = request.facts;
          if (!isRecord(facts) || !(facts.port instanceof MessagePort)) {
            throw new Error("Auth profile read returned no field transport");
          }
          try {
            assertCurrent();
            if (request.stage !== "prepare" || facts.kind !== "auth-sources-read" || rows) {
              throw new Error("Auth profile read requested an invalid field transfer");
            }
            const value = receiveAuthProfileUpdateValue(facts.port);
            if (!isRecord(value)) {
              throw new Error("Auth profile read returned no source rows");
            }
            rows = new Map(
              sources.map((source) => [
                source.databasePath,
                decodeAuthProfileReadRows(value[source.databasePath]),
              ]),
            );
            assertCurrent();
            if (!grant()) {
              throw new Error("Auth profile read authority expired");
            }
          } finally {
            facts.port.close();
          }
        }),
      }),
    },
  ).finally(() => lent?.release());
  assertCurrent();
  if (result && !rows) {
    throw new Error("Auth profile read completed without its rows");
  }
  for (const refresh of authorizationRefreshes) {
    const row = rows?.get(refresh.databasePath);
    if (
      row?.store.status === "readable" &&
      getRuntimeAuthProfileStoreMutationRevisionAtDatabasePath(refresh.databasePath) ===
        refresh.revision &&
      readAuthProfileRowsReceipt(refresh.databasePath) === refresh.receipt
    ) {
      refresh.apply(row.store.raw);
    }
  }
  return rows;
}

export async function readUserModelAuthProfileAsync(
  authProfileId: string,
  context: OpenClawStateWorkerContext,
): Promise<UserModelAuthProfile | undefined> {
  const profile = await runOpenClawStateWorkerOperation(
    context,
    (scope) =>
      scope.execute({
        type: "authProfiles.personal",
        input: { profileId: authProfileId, artifactPreserving: isArtifactPreservingStateRead() },
      }),
    { existingOnly: true },
  );
  context.admission.assertCurrent();
  if (profile) {
    registerUserModelAuthProfileSecrets(profile.credential);
  }
  return profile;
}

export async function readPersonalCatalogProfiles(
  selection: PersonalCatalogSelection,
  context: OpenClawStateWorkerContext,
): Promise<PersonalCatalogProfiles> {
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "userModelAccounts.catalog", selection: { ...selection } },
    { context, current: true, preferIndependentWarmRead: true },
  );
  context.admission.assertCurrent();
  const result = reply?.catalog;
  for (const profile of Object.values(result?.profiles ?? {})) {
    registerUserModelAuthProfileSecrets(profile.credential);
  }
  return result ?? { links: [], profiles: {} };
}
