import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { Result } from "@openclaw/normalization-core/result";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveStateDir } from "../../config/paths.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { openOpenClawAgentSqliteWorkerStore } from "../../state/openclaw-agent-worker-store.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "../../state/openclaw-state-worker-error.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { resolveProviderAuthAliasMap } from "../provider-auth-aliases.js";
import {
  AUTH_STORE_VERSION,
  OAUTH_REFRESH_CALL_TIMEOUT_MS,
  reportCommittedInlineAuthFailure,
} from "./constants.js";
import type { InlineAuthFailureOperations } from "./inline-usage-kernel.js";
import { publishInlineAuthFailure } from "./inline-usage-publication.js";
import {
  prepareAuthProfileMigrationCandidates,
  assertAuthProfileMigrationStateAtDatabasePath,
} from "./legacy-source-diagnostic.js";
import { resolveLegacyAuthProfileSourceCandidates } from "./legacy-source-files.js";
import { observeOAuthRefreshFenceSettlement } from "./oauth-refresh-fence.js";
import { isPendingOAuthRefreshFence } from "./oauth-refresh-marker.js";
import { selectNewerMainOAuthCredential } from "./oauth-shared.js";
import { withAuthProfileCleanup } from "./operation-cleanup.js";
import { shouldUseMainOwnerForLocalOAuthCredential } from "./ownership.js";
import { resolveSharedAuthStoreOwnershipAsync } from "./path-resolve.async.js";
import { resolveSharedAuthStoreOwnership } from "./path-resolve.js";
import { mergeAuthProfileStores } from "./persisted.js";
import { authProfileRuntimeMode } from "./runtime-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshotAtDatabasePath,
  listRuntimeAuthProfileStoreSnapshotsForSharedOwner,
} from "./runtime-snapshots.js";
import { resolveSharedMainAuthAgentDir } from "./shared-main-dir.js";
import {
  loadPersistedAuthProfileStoreFromRows,
  prepareAgentAuthProfileRowsRead,
  readSharedAuthProfileRows,
} from "./sqlite-read.js";
import { resolveAuthProfileDatabasePath } from "./sqlite.js";
import { getScopedAuthProfileEnv, resolveRuntimeAuthProfileAgentDir } from "./store.js";
import {
  createAuthProfileUsageReceipt,
  type AuthProfileUsageInput,
  type AuthProfileUsageReceipt,
  type AuthProfileUsageResult,
} from "./store.worker-contract.js";
import type { AuthProfileRowRead, AuthProfileStore } from "./types.js";
import { reserveAuthProfileUsagePreparation } from "./usage-lifecycle.js";
import type { PersonalAuthProfileUsageReduction } from "./usage-reduction.js";

/** Capture every possible physical owner before choosing inherited ownership asynchronously. */
export async function withAuthProfileUsage<T>(
  store: AuthProfileStore,
  profileId: string,
  agentDir: string | undefined,
  consume: (usage: {
    observed: AuthProfileStore;
    record: (
      reduction: PersonalAuthProfileUsageReduction,
      providerKey?: string,
    ) => Promise<AuthProfileUsageReceipt | null>;
  }) => Promise<T>,
  rejectedOAuthAccessHash?: string,
): Promise<T> {
  const mode = authProfileRuntimeMode.getStore();
  if (mode?.kind === "env-only") {
    const observed: AuthProfileStore = { version: AUTH_STORE_VERSION, profiles: {} };
    return consume({
      observed,
      record: async () => createAuthProfileUsageReceipt(observed),
    });
  }
  const scopedSharedStore = mode && structuredClone(mode.sharedStore);
  const env = cloneEnvWithPlatformSemantics(getScopedAuthProfileEnv() ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const selectedDir = resolveRuntimeAuthProfileAgentDir(agentDir);
  const context = captureOpenClawStateWorkerContext({ env });
  const capturedOwnership = resolveSharedAuthStoreOwnershipAsync(context).then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
  const localPath = selectedDir ? resolveAuthProfileDatabasePath(selectedDir) : undefined;
  const legacyPath = resolveAuthProfileDatabasePath(resolveSharedMainAuthAgentDir(env));
  const readers = new Map<string, Awaited<ReturnType<typeof prepareAgentAuthProfileRowsRead>>>();
  const executions = new Map<
    string,
    Promise<Result<Awaited<ReturnType<typeof captureOpenClawAgentDatabaseExecutionAsync>>, unknown>>
  >();
  const preparation = reserveAuthProfileUsagePreparation([
    context.admission.identity.key,
    `path:${context.admission.identity.canonicalPath}`,
    ...(mode ? [] : [`path:${legacyPath}`]),
    ...(localPath ? [`path:${localPath}`] : []),
  ]);
  let committed: AuthProfileUsageReceipt | undefined;
  const executeUsage = async (): Promise<T> => {
    for (const databasePath of new Set([
      ...(mode ? [] : [legacyPath]),
      ...(localPath ? [localPath] : []),
    ])) {
      const reader = await prepareAgentAuthProfileRowsRead({ databasePath, env });
      readers.set(databasePath, reader);
      const target = { path: databasePath, agentId: reader.agentId, env };
      const identity = reader.databaseIdentity;
      if (!identity) {
        throw new Error("SQLite worker database path must identify a regular file");
      }
      executions.set(
        databasePath,
        captureOpenClawAgentDatabaseExecutionAsync(
          target,
          identity.key.startsWith("file:") ? toAgentExecutionConstraints(identity) : {},
        ).then(
          (value) => ({ ok: true, value }) as const,
          (error: unknown) => ({ ok: false, error }) as const,
        ),
      );
    }
    await preparation.ready;
    const ownershipResult = await capturedOwnership;
    if (!ownershipResult.ok) {
      throw ownershipResult.error;
    }
    const ownership = ownershipResult.value;
    const sharedPath =
      ownership.location === "state-db" ? context.admission.databasePath : legacyPath;
    const main = Boolean(mode) || !selectedDir || localPath === sharedPath;
    const read = (databasePath: string) =>
      databasePath === context.admission.databasePath
        ? readSharedAuthProfileRows(context)
        : readers.get(databasePath)!.read();
    const readUsageScope = async () => {
      const localRows = localPath ? await read(localPath) : undefined;
      const sharedRows = mode
        ? undefined
        : localPath === sharedPath
          ? localRows!
          : await read(sharedPath);
      const local = localRows ? loadPersistedAuthProfileStoreFromRows(localRows, localPath!) : null;
      const shared = sharedRows
        ? loadPersistedAuthProfileStoreFromRows(sharedRows, sharedPath)
        : null;
      const localProfile = local?.profiles[profileId];
      const sharedProfile = shared?.profiles[profileId];
      const useShared =
        !mode &&
        (main ||
          !selectedDir ||
          (localProfile
            ? shouldUseMainOwnerForLocalOAuthCredential({
                profileId,
                local: localProfile,
                main: sharedProfile,
              })
            : Boolean(sharedProfile)));
      const selected = (useShared ? shared : local) ?? {
        version: AUTH_STORE_VERSION,
        profiles: {},
      };
      const observed = scopedSharedStore
        ? mergeAuthProfileStores(scopedSharedStore, selected)
        : selected;
      const requested =
        rejectedOAuthAccessHash && !main && local && shared
          ? mergeAuthProfileStores(shared, local).profiles[profileId]
          : observed.profiles[profileId];
      const requestCredential =
        rejectedOAuthAccessHash &&
        requested?.type === "oauth" &&
        sharedProfile?.type === "oauth" &&
        requested !== sharedProfile
          ? (selectNewerMainOAuthCredential(requested, sharedProfile) ?? requested)
          : requested;
      return { useShared, selected, observed, requestCredential };
    };
    let usageScope = await readUsageScope();
    const isPending = ({ selected, requestCredential }: typeof usageScope) => {
      const owner = selected.profiles[profileId];
      return (
        (requestCredential?.type === "oauth" && isPendingOAuthRefreshFence(requestCredential)) ||
        (owner?.type === "oauth" && isPendingOAuthRefreshFence(owner))
      );
    };
    if (rejectedOAuthAccessHash && isPending(usageScope)) {
      preparation.release();
      await observeOAuthRefreshFenceSettlement({
        label: "auth profile usage",
        timeoutMs: OAUTH_REFRESH_CALL_TIMEOUT_MS,
        read: readUsageScope,
        isPending,
        resolve: async (settled) => {
          usageScope = settled;
          return null;
        },
      });
    }
    const { useShared, selected, observed, requestCredential } = usageScope;
    const databasePath = useShared ? sharedPath : localPath!;
    const inherited = useShared && !main;
    const owner = {
      get databaseIdentity() {
        return databasePath === context.admission.databasePath
          ? context.admission.identity
          : execution?.fileIdentity;
      },
      databasePath,
      sharedDatabasePath: sharedPath,
      location: ownership.location,
      env,
    };
    const candidates = resolveLegacyAuthProfileSourceCandidates({
      agentDir: useShared ? undefined : selectedDir,
      env,
    });
    const sourcePaths = new Set([...(mode ? [] : [sharedPath]), ...(localPath ? [localPath] : [])]);
    const capturedExecution = await executions.get(databasePath);
    if (capturedExecution && !capturedExecution.ok) {
      throw capturedExecution.error;
    }
    const execution = capturedExecution?.value;
    const assertCurrent = () => {
      context.admission.assertCurrent();
      context.maintenanceScope?.assertAdmission();
      for (const sourcePath of sourcePaths) {
        readers.get(sourcePath)?.assertCurrent();
      }
      execution?.assertCurrent();
      if (resolveSharedAuthStoreOwnership(env) !== ownership) {
        throw new Error("Auth profile shared owner changed before write admission");
      }
      assertAuthProfileMigrationStateAtDatabasePath(databasePath);
    };
    await prepareAuthProfileMigrationCandidates({
      databasePath,
      candidates,
      hasCredentials: Object.keys(selected.profiles).length > 0,
      assertCurrent,
    });
    assertCurrent();
    const providerAliases = resolveProviderAuthAliasMap({ env });
    let recordingStarted = false;
    const operation = consume({
      observed,
      async record(reduction, providerKey) {
        recordingStarted = true;
        const input: AuthProfileUsageInput = {
          profileId,
          reduction,
          inherited,
          providerKey,
          providerAliases,
          scopedSharedStore,
          expectedCredential: selected.profiles[profileId],
        };
        if (reduction.kind === "failure" && rejectedOAuthAccessHash) {
          if (!requestCredential) {
            return createAuthProfileUsageReceipt(observed);
          }
          input.reduction = {
            ...reduction,
            rejectedOAuthAccessHash,
            expectedProfile: requestCredential,
          };
        }
        let receipt: AuthProfileUsageReceipt | undefined;
        const publish = async (
          result: AuthProfileUsageResult,
          readTarget: () => Promise<AuthProfileRowRead>,
        ) => {
          if (!result.ok) {
            const error = new Error("Auth usage transaction failed");
            retainOpenClawStateWorkerErrorPayload(error, result.error);
            throw hydrateOpenClawStateWorkerError(error, { includeOrdinary: true });
          }
          receipt = result.receipt;
          committed = receipt;
          if (receipt.result) {
            await publishInlineAuthFailure(owner, receipt, readTarget, assertCurrent);
            store.usageStats = { ...store.usageStats, [profileId]: receipt.result };
            if (reduction.kind === "success" && !inherited) {
              store.lastGood = {
                ...Object.fromEntries(
                  Object.entries(store.lastGood ?? {}).filter(([key]) => {
                    const normalized = normalizeProviderId(key);
                    return (providerAliases[normalized] ?? normalized) !== providerKey;
                  }),
                ),
                ...(providerKey ? { [providerKey]: profileId } : {}),
              };
            }
          }
          return receipt;
        };
        try {
          if (databasePath === context.admission.databasePath) {
            return await runOpenClawStateWorkerOperation(
              context,
              async (scope) =>
                publish(await scope.execute({ type: "authProfiles.usage", input }), () =>
                  readSharedAuthProfileRows(context, false),
                ),
              {
                assertCurrent,
                createAdmission: createSqliteWorkerWriteAdmission(assertCurrent, [databasePath]),
              },
            );
          }
          const target = { path: databasePath, agentId: execution!.agentId, env };
          return await runOpenClawAgentWriteAdmission(
            target,
            async () => {
              const client = await openOpenClawAgentSqliteWorkerStore<InlineAuthFailureOperations>(
                target,
                { execution: execution! },
                {
                  moduleUrl: resolveRuntimeWorkerUrl(
                    runtimeProcessEntrypoints.authProfileInlineUsage,
                  ),
                  input: {},
                },
              );
              return withAuthProfileCleanup(
                () =>
                  client.run(
                    async (scope) =>
                      publish(await scope.execute({ type: "authProfiles.usage", input }), () =>
                        scope.execute({ type: "authProfiles.inlineSnapshot", input: undefined }),
                      ),
                    assertCurrent,
                  ),
                async (outcome) => {
                  try {
                    await client.close();
                  } catch (error) {
                    throw !outcome.ok
                      ? new AggregateError(
                          [outcome.error, error],
                          "Auth usage and client cleanup failed",
                          { cause: outcome.error },
                        )
                      : error;
                  }
                },
              );
            },
            true,
          );
        } catch (error) {
          const outcomeUnknown = hasSqliteWorkerOutcomeUnknown(error);
          if (receipt || outcomeUnknown) {
            try {
              context.admission.assertCurrent();
              readers.get(databasePath)?.assertCurrent();
              const derived = useShared
                ? listRuntimeAuthProfileStoreSnapshotsForSharedOwner(owner)
                : [];
              clearRuntimeAuthProfileStoreSnapshotAtDatabasePath(
                databasePath,
                useShared ? undefined : selectedDir,
              );
              for (const entry of derived) {
                clearRuntimeAuthProfileStoreSnapshotAtDatabasePath(
                  entry.databasePath,
                  entry.agentDir,
                );
              }
            } catch (invalidationError) {
              reportCommittedInlineAuthFailure(
                "auth usage snapshot invalidation failed",
                invalidationError,
              );
            }
          }
          if (receipt) {
            reportCommittedInlineAuthFailure(
              "auth usage committed before publication or cleanup failed",
              error,
            );
            return receipt;
          }
          if (outcomeUnknown) {
            throw error;
          }
          if (isSqliteLockError(error)) {
            return null;
          }
          throw error;
        }
      },
    });
    // Preparation orders overlapping health updates; reserve the database only
    // once routing and provider observations have produced a ready write.
    if (!recordingStarted) {
      preparation.release();
    }
    return await operation;
  };
  return withAuthProfileCleanup(executeUsage, async (outcome) => {
    try {
      const released = await Promise.allSettled([
        ...[...readers.values()].map((reader) => reader.dispose()),
        ...[...executions.values()].map(async (captured) => {
          const execution = await captured;
          if (execution.ok) {
            await execution.value.release();
          }
        }),
      ]);
      const failures = released.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length) {
        if (committed) {
          reportCommittedInlineAuthFailure(
            "auth usage committed before owner cleanup failed",
            failures,
          );
        } else {
          throw new AggregateError(
            [...(!outcome.ok ? [outcome.error] : []), ...failures],
            "Auth usage read owner cleanup failed",
            { cause: (!outcome.ok ? outcome.error : undefined) ?? failures[0] },
          );
        }
      }
    } finally {
      preparation.release();
    }
  });
}
