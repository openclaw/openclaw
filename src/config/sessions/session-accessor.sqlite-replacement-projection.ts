import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import {
  readOpenClawAgentDatabaseIdentity,
  type OpenClawAgentDatabaseIdentity,
} from "../../state/openclaw-agent-db-identity.js";
import { deferOpenClawAgentPostCommitPublication } from "../../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { supportsOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { resolveStateDir } from "../state-dir.js";
import { isInternalSessionEffectsKey } from "./internal-session-key.js";
import { withNativeSessionCommitContext } from "./session-accessor.sqlite-commit-context.js";
import type {
  SessionEntryReplacementSnapshot,
  SessionEntryReplacementUpdate,
} from "./session-accessor.sqlite-contract.js";
import type { SessionCreationSnapshot } from "./session-accessor.sqlite-creation-read.js";
import {
  captureNativeSessionWorkerDeletion,
  runSqliteSessionDeletionTransaction as runOpenClawAgentWriteTransaction,
} from "./session-accessor.sqlite-deletion.js";
import { prepareSessionIdentityPublication } from "./session-accessor.sqlite-identity.js";
import { finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort } from "./session-accessor.sqlite-maintenance.js";
import { runPreparedSqliteSessionWrite } from "./session-accessor.sqlite-prepared-write.js";
import type {
  ReplacementProjectionOptions,
  ReplacementProjectionParams,
} from "./session-accessor.sqlite-replacement-projection.types.js";
import {
  readSessionEntryReplacementState,
  type SessionEntryReplacementState,
} from "./session-accessor.sqlite-replacement-read.js";
import {
  commitSessionEntryReplacementsInDatabase,
  encodeTranscriptBlocks,
} from "./session-accessor.sqlite-replacement-state.js";
import type {
  SqliteSessionEntryReplacement,
  SessionEntryReplacementCommit,
} from "./session-accessor.sqlite-replacement-types.js";
import {
  commitSessionEntryReplacementsInWorker,
  prepareSessionEntryReplacementDatabase,
} from "./session-accessor.sqlite-replacement-worker.js";
import {
  resolveSqliteScope,
  resolveSqliteWriteAdmissionScope,
  prepareSqliteScope,
  resolveSqliteTranscriptArchiveDirectory,
  toDatabaseOptions,
  withSqliteSessionDatabase,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import type {
  SessionEntryCommitContext,
  SessionEntryReplacement,
} from "./session-accessor.types.js";
import {
  captureSessionActorStorageOwner,
  type SessionActorStorageBinding,
} from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import { SessionEntryCreationNotCommittedError } from "./session-creation-operation.js";
import {
  composeSessionSourceAssertion,
  prepareSessionSourceEffect,
} from "./session-source-authority.js";
import type { TranscriptInitialization } from "./session-transcript-initialization.types.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { prepareSessionMaintenancePreservation } from "./store-maintenance-preserve.js";
import { resolveMaintenanceConfig } from "./store-maintenance-runtime.js";

export type SessionEntryCanonicalReplacement = SqliteSessionEntryReplacement & {
  previousSessionKeys: readonly string[];
};

type CreationProjection = {
  certifyNotCommitted?: true;
  scope: ResolvedSqliteScope & { path: string; env: NodeJS.ProcessEnv };
  sessionKey: string;
  creationSnapshot: SessionCreationSnapshot & { databaseIdentity: string };
  initializeTranscript?: TranscriptInitialization;
  onWriterAdmitted?: () => void;
};

async function applyMemorySessionEntryReplacementProjection<T, TReplacement>(
  memory: SessionActorStorageBinding | undefined,
  params: ReplacementProjectionParams<T, TReplacement> & { env: NodeJS.ProcessEnv },
  normalize: (replacements: Iterable<TReplacement> | undefined) => SqliteSessionEntryReplacement[],
  creation?: CreationProjection,
): Promise<T> {
  const snapshots = memory
    ? await memory.actor.storage!.read(
        {
          type: "session.entries.read",
          input: {
            sessionKeys: params.sessionKeys,
            includeSessionWindowOwner: params.includeSessionWindowOwner,
            includeLabelOwners: params.includeLabelOwners,
          },
        },
        memory.authority,
      )
    : [];
  if (params.includeArchiveUndoMarkers) {
    throw new Error("Archive Undo is unavailable for memory-only sessions.");
  }
  const prepared = new Map(snapshots.map(({ sessionKey, entry }) => [sessionKey, entry]));
  const windowOwner =
    params.includeSessionWindowOwner &&
    memory?.actor.storage!.readCurrent(
      { type: "session.entry.readById", input: { sessionId: params.includeSessionWindowOwner } },
      memory.authority,
    )?.sessionKey;
  const selectedKeys = params.sessionKeys
    ? new Set([...params.sessionKeys, ...(windowOwner ? [windowOwner] : [])])
    : undefined;
  const updated = await params.update(structuredClone(snapshots));
  const requested = normalize(updated.replacements);
  const seen = new Set<string>();
  for (const replacement of requested) {
    if (selectedKeys && !selectedKeys.has(replacement.sessionKey)) {
      throw new Error(
        `Session entry replacement is outside the selected key set: ${replacement.sessionKey}`,
      );
    }
    if (replacement.previousSessionKeys) {
      if (seen.has(replacement.sessionKey)) {
        throw new Error(`Session entry replacements overlap at ${replacement.sessionKey}`);
      }
      seen.add(replacement.sessionKey);
    }
  }
  const applicable = requested.filter(
    ({ sessionKey, previousSessionKeys }) =>
      prepared.has(sessionKey) ||
      creation?.sessionKey === sessionKey ||
      previousSessionKeys?.length === 0,
  );
  if (params.requireWriteSuccess && requested.length > 0 && (!memory || applicable.length === 0)) {
    throw new Error("session entry replacements did not persist any rows");
  }
  if (!memory || applicable.length === 0) {
    return updated.result;
  }
  const replacements = applicable.flatMap((replacement) => {
    if (replacement.previousSessionKeys?.some((key) => key !== replacement.sessionKey)) {
      throw new Error("Memory session replacement cannot retain legacy aliases");
    }
    const transcript =
      params.preparedTranscript?.sessionKey === replacement.sessionKey
        ? params.preparedTranscript.events
        : undefined;
    return [
      {
        sessionKey: replacement.sessionKey,
        expected: prepared.get(replacement.sessionKey),
        entry: replacement.entry,
        label:
          params.labelClaim?.sessionKey === replacement.sessionKey
            ? params.labelClaim.label
            : undefined,
        owner:
          params.ownerAssignment?.sessionKey === replacement.sessionKey
            ? params.ownerAssignment.owner
            : undefined,
        transcriptEvents: transcript,
      },
    ];
  });
  const commit = async (assertSourceCurrent?: () => void) => {
    const source = await prepareSessionSourceEffect(
      composeSessionSourceAssertion([params.assertCommitAllowed, assertSourceCurrent]),
    );
    await using _ = { [Symbol.asyncDispose]: async () => source.release?.() };
    const config = params.skipMaintenance === false ? resolveMaintenanceConfig() : undefined;
    const preservation =
      config && config.mode !== "warn"
        ? await prepareSessionMaintenancePreservation(memory.path, { env: params.env })
        : undefined;
    try {
      readSessionActorStorageResult(
        await memory.actor.storage!.mutate(
          {
            type: "session.entry.replacements",
            input: {
              replacements,
              consumePendingReset: params.consumePendingReset,
              ...(config && preservation
                ? {
                    maintenance: {
                      config,
                      preservation: preservation.capture(),
                      activeSessionKey: params.activeSessionKey,
                    },
                  }
                : {}),
            },
          },
          {
            ...memory.authority,
            workspaceEvidence: [
              ...(memory.authority.workspaceEvidence ?? []),
              ...(source.workspaceEvidence ?? []),
            ],
            readCustody: [...(memory.authority.readCustody ?? []), ...(source.readCustody ?? [])],
            assertCurrent() {
              memory.authority.assertCurrent();
              source.assertCurrent();
              preservation?.capture();
            },
          },
          { committed: () => params.onLifecycleCommitted?.(false) },
        ),
      );
      if (params.afterCommitted) {
        const handle = await memory.actor.storage!.acquire(memory.actor.target.sessionKey);
        try {
          await params.afterCommitted(updated.result, {
            env: params.env,
            assertCurrent() {
              handle.assertCurrent();
              memory.authority.assertCurrent();
            },
          });
        } finally {
          await handle.release();
        }
      }
      return updated.result;
    } finally {
      preservation?.dispose();
    }
  };
  return params.withCommit ? params.withCommit(commit) : commit();
}

async function applySqliteSessionEntryReplacementProjection<T, TReplacement>(
  params: ReplacementProjectionParams<T, TReplacement>,
  normalize: (replacements: Iterable<TReplacement> | undefined) => SqliteSessionEntryReplacement[],
  creation?: CreationProjection,
): Promise<T> {
  const target = {
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionKey: params.activeSessionKey ?? params.sessionKeys?.[0] ?? "",
    storePath: params.storePath,
    env: params.env,
  };
  const authority = { assertCurrent: () => params.assertCommitAllowed?.(), authorize() {} };
  const captured = captureSessionActorStorageOwner(target, authority);
  if (captured) {
    if (params.skipChangedExactRows) {
      return (await params.update([])).result;
    }
    const env = cloneEnvWithPlatformSemantics(
      params.env ?? { OPENCLAW_STATE_DIR: path.resolve(captured.path, "../../../..") },
    );
    env.OPENCLAW_STATE_DIR = resolveStateDir(env);
    const memoryParams = { ...params, env };
    if (
      captured.binding?.agentId === captured.agentId &&
      path.resolve(captured.binding.path) === path.resolve(captured.path)
    ) {
      return applyMemorySessionEntryReplacementProjection(
        { ...captured.binding, authority: captured.authority },
        memoryParams,
        normalize,
        creation,
      );
    }
    const owner = captured.owner;
    const sessionKey = owner?.listSessionEntries(captured.authority, "list")[0]?.sessionKey;
    const actor =
      owner && sessionKey
        ? await owner.acquireExisting(sessionKey, {
            assertCurrent: () => captured.authority.assertCurrent(),
            assertReadable: () => captured.authority.assertCurrent(),
          })
        : undefined;
    try {
      return await applyMemorySessionEntryReplacementProjection(
        actor ? { ...captured, actor } : undefined,
        memoryParams,
        normalize,
        creation,
      );
    } finally {
      await actor?.release();
    }
  }
  const env = cloneEnvWithPlatformSemantics(params.env ?? process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  target.env = env;
  const admission =
    !creation && isMainThread ? resolveSqliteWriteAdmissionScope(target) : undefined;
  const scope =
    creation?.scope ??
    admission ??
    (isMainThread ? await prepareSqliteScope(target, params.signal) : resolveSqliteScope(target));
  scope.path ??= resolveOpenClawAgentSqlitePath(toDatabaseOptions(scope));
  const absentCreation =
    creation &&
    creation.creationSnapshot.existingEntry === undefined &&
    creation.creationSnapshot.targetEntry === undefined &&
    creation.creationSnapshot.legacyKeys.length === 0;
  const selected = uniqueStrings(params.sessionKeys ?? []);
  let chatKeys: string[] | undefined;
  if (selected.length === 1 && !params.includeSessionWindowOwner) {
    if (
      absentCreation &&
      params.skipMaintenance !== false &&
      !params.creationOperation &&
      !params.labelClaim
    ) {
      chatKeys = selected;
    } else if (!creation && params.skipMaintenance && params.includeLabelOwners) {
      chatKeys = [selected[0]!, "label:" + params.includeLabelOwners];
    }
  }
  const preparedWrite = await runPreparedSqliteSessionWrite(
    scope,
    async (preparedScope) => {
      creation?.onWriterAdmitted?.();
      if (creation) {
        try {
          params.assertCommitAllowed?.();
        } catch (error) {
          throw creation.certifyNotCommitted
            ? new SessionEntryCreationNotCommittedError(error)
            : error;
        }
      }
      const resolved = { ...preparedScope, env };
      const databaseOptions = {
        ...toDatabaseOptions(resolved),
        ...(chatKeys ? { admissionScope: { chatKeys } } : {}),
        path: resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolved)),
      };
      const useWorker =
        creation !== undefined ||
        params.memberSourceRoleImport !== undefined ||
        (isMainThread && supportsOpenClawAgentDatabaseExecution(databaseOptions));
      const readNative = () =>
        withSqliteSessionDatabase(databaseOptions, (database) => ({
          ...readSessionEntryReplacementState(database, params),
          databaseIdentity: readOpenClawAgentDatabaseIdentity(database).identity,
        }));
      const snapshot: SessionEntryReplacementState & {
        databaseIdentity?: OpenClawAgentDatabaseIdentity;
      } = absentCreation
        ? {
            entries: [],
            expectedRows: new Map(),
            labelOwnerKeys: [],
            selectedSessionKeys: [creation.sessionKey],
            databaseIdentity: creation.creationSnapshot.databaseIdentity,
          }
        : useWorker
          ? await withSessionHistoryWorkerDatabase(
              databaseOptions,
              async (owner) => {
                const read = () =>
                  owner.readExactEntries({
                    sessionKeys: params.sessionKeys ?? [],
                    projection: "replacement",
                    replacementSelection: {
                      fieldPatch: params.fieldPatch,
                      includeArchiveUndoMarkers: params.includeArchiveUndoMarkers,
                      sessionKeys: params.sessionKeys,
                      includeSessionWindowOwner: params.includeSessionWindowOwner,
                      includeLabelOwners: params.includeLabelOwners,
                    },
                    env: { ...resolved.env },
                  });
                let result = await read();
                if (!result.replacement) {
                  await prepareSessionEntryReplacementDatabase(
                    databaseOptions,
                    () => {
                      owner.assertCurrent();
                      params.assertCommitAllowed?.();
                    },
                    params.retainedExecution,
                    params.followRegistration,
                  );
                  result = await read();
                }
                if (!result.replacement) {
                  throw new Error("Session replacement snapshot lost its initialized database");
                }
                return result.replacement;
              },
              sessionStoreLane,
            )
          : await readNative();
      const { entries, expectedRows, labelOwnerKeys } = snapshot;
      const selectedKeys = snapshot.selectedSessionKeys
        ? new Set(snapshot.selectedSessionKeys)
        : undefined;
      const operation = await params.update(entries);
      const replacements = normalize(operation.replacements);
      const claimedCanonicalKeys = new Set<string>();
      for (const replacement of replacements) {
        const previousSessionKeys = replacement.previousSessionKeys;
        const canonical = previousSessionKeys !== undefined;
        if (canonical && !replacement.sessionKey) {
          throw new Error("Session entry replacement requires a key");
        }
        if (
          canonical &&
          [replacement.sessionKey, ...(previousSessionKeys ?? [])].some(isInternalSessionEffectsKey)
        ) {
          throw new Error(
            "Session entry canonical replacement cannot target internal effects rows",
          );
        }
        for (const sessionKey of [replacement.sessionKey, ...(previousSessionKeys ?? [])]) {
          if (selectedKeys && !selectedKeys.has(sessionKey)) {
            throw new Error(
              `Session entry replacement is outside the selected key set: ${sessionKey}`,
            );
          }
          if (canonical) {
            if (claimedCanonicalKeys.has(sessionKey)) {
              throw new Error(`Session entry replacements overlap at ${sessionKey}`);
            }
            claimedCanonicalKeys.add(sessionKey);
          }
        }
        if (canonical) {
          for (const previousSessionKey of previousSessionKeys) {
            if (!expectedRows.has(previousSessionKey)) {
              throw new Error(
                `Session entry canonical projection cannot replace missing alias ${previousSessionKey}`,
              );
            }
          }
        }
      }

      const applicable = replacements.filter(
        (replacement) =>
          replacement.previousSessionKeys ||
          expectedRows.has(replacement.sessionKey) ||
          creation?.sessionKey === replacement.sessionKey,
      );
      if (params.requireWriteSuccess && replacements.length > 0 && applicable.length === 0) {
        throw new Error("session entry replacements did not persist any rows");
      }
      if (applicable.length === 0) {
        return {
          deletedEntries: [],
          commit: () => ({ maintenancePlans: [], result: operation.result }),
        };
      }
      const mutationKeys = new Set(
        applicable.flatMap((replacement) => [
          replacement.sessionKey,
          ...(replacement.previousSessionKeys ?? []),
        ]),
      );
      const validationKeys = new Set([
        ...mutationKeys,
        ...labelOwnerKeys,
        ...(params.fieldPatch ? (selectedKeys ?? []) : []),
      ]);

      const deletedOwners = [...mutationKeys].flatMap((sessionKey) => {
        const entry = expectedRows.get(sessionKey)?.entry;
        return entry && !applicable.some((replacement) => replacement.sessionKey === sessionKey)
          ? [{ entry, sessionKey }]
          : [];
      });
      return {
        deletedEntries: deletedOwners,
        commit: async (assertSourceCurrent) => {
          const nativeDeletion = captureNativeSessionWorkerDeletion(deletedOwners);
          const preparedPreservation =
            params.skipMaintenance === false
              ? await prepareSessionMaintenancePreservation(params.storePath, {
                  native: !useWorker,
                  env: resolved.env,
                })
              : undefined;
          try {
            const maintenance = preparedPreservation
              ? {
                  activeSessionKey: params.activeSessionKey ?? "",
                  archiveDirectory: resolveSqliteTranscriptArchiveDirectory(resolved),
                  maintenance: resolveMaintenanceConfig(),
                  preservation: preparedPreservation.capture(),
                  storePath: params.storePath,
                }
              : undefined;
            const assertCurrent = composeSessionSourceAssertion(
              [assertSourceCurrent, params.assertCommitAllowed],
              (assertSources) => {
                assertSources();
                if (
                  maintenance &&
                  !isDeepStrictEqual(maintenance.preservation, preparedPreservation?.capture())
                ) {
                  throw new Error("Session maintenance protection changed before replacement");
                }
              },
            );
            const input: SessionEntryReplacementCommit = {
              ...(chatKeys ? { postgresKeys: chatKeys } : {}),
              memberSourceRoleImport: params.memberSourceRoleImport,
              creationOperation: params.creationOperation,
              fieldPatch: params.fieldPatch,
              expectedRows,
              labelOwnerKeys,
              includeLabelOwners: params.includeLabelOwners,
              validationKeys: [...validationKeys],
              skipChangedExactRows: params.skipChangedExactRows,
              replacements: applicable,
              checkPendingArchiveRecovery: params.checkPendingArchiveRecovery,
              consumePendingReset: params.consumePendingReset,
              ownerAssignment: params.ownerAssignment,
              labelClaim: params.labelClaim,
              preparedTranscript: params.preparedTranscript && {
                sessionKey: params.preparedTranscript.sessionKey,
                sessionId: params.preparedTranscript.sessionId,
                encodedBlocks: encodeTranscriptBlocks(params.preparedTranscript.events),
                sharedFork: params.preparedTranscript.sharedFork,
              },
              maintenance,
            };
            if (!useWorker) {
              return await withSqliteSessionDatabase(
                databaseOptions,
                (owned) =>
                  withNativeSessionCommitContext(
                    owned,
                    resolved.env,
                    (source) => {
                      const committed = runOpenClawAgentWriteTransaction(
                        (database) => {
                          if (params.onLifecycleCommitted || params.onCommittedEntries) {
                            deferOpenClawAgentPostCommitPublication(database, () => {
                              params.onCommittedEntries?.(
                                result.current,
                                result.patchDiffBaselines,
                              );
                              params.onLifecycleCommitted?.(result.pendingArchiveRecovery);
                            });
                          }
                          const result = commitSessionEntryReplacementsInDatabase(
                            database,
                            input,
                            () => {
                              assertCurrent();
                              source?.assertCurrent();
                            },
                            preparedPreservation?.refreshCandidates,
                          );
                          return {
                            ...result,
                            publish: prepareSessionIdentityPublication(
                              database,
                              resolved.agentId,
                              result.previous,
                              result.current,
                            ),
                          };
                        },
                        databaseOptions,
                        {
                          operationLabel: "session.entry-replacements",
                          postgresSessionKey: chatKeys,
                        },
                      );
                      committed.publish();
                      return {
                        maintenancePlans: committed.maintenancePlans,
                        result: operation.result,
                      };
                    },
                    params.afterCommitted
                      ? (source) => params.afterCommitted!(operation.result, source)
                      : undefined,
                  ),
                assertCurrent,
              );
            }
            if (typeof snapshot.databaseIdentity !== "string") {
              throw new Error("Session replacement requires its durable database identity");
            }
            const committed = await commitSessionEntryReplacementsInWorker(
              databaseOptions,
              snapshot.databaseIdentity,
              { ...input, initializeTranscript: creation?.initializeTranscript },
              assertCurrent,
              {
                identityAgentId: resolved.agentId,
                beforeCommit: (_publication, retained) => {
                  preparedPreservation?.capture(retained);
                },
                onLifecycleCommitted: params.onLifecycleCommitted,
                onCommittedEntries: params.onCommittedEntries,
                afterCommitted: params.afterCommitted
                  ? (context) => params.afterCommitted!(operation.result, context)
                  : undefined,
              },
              params.retainedExecution,
              nativeDeletion,
            );
            return { maintenancePlans: committed.maintenancePlans, result: operation.result };
          } finally {
            preparedPreservation?.dispose();
          }
        },
      };
    },
    "session.entry-replacements",
    params.withCommit,
    admission ? () => prepareSqliteScope(target, params.signal) : undefined,
    params.fieldPatch ? "worker" : "foreground",
    params.signal,
    chatKeys,
  );
  const committed = preparedWrite.result;
  await finalizeSessionEntryMaintenancePlansAfterWriterReleaseBestEffort(
    preparedWrite.scope,
    committed.maintenancePlans,
    { deletedEntriesBeforeMaintenance: preparedWrite.deletedEntries },
  );
  return committed.result;
}

export async function applySessionEntryCreationReplacement(
  params: ReplacementProjectionOptions &
    CreationProjection & {
      entry: SessionEntryReplacement["entry"];
      previousSessionKeys: readonly string[];
      afterCommitted?: (context: SessionEntryCommitContext) => Promise<void>;
    },
): Promise<void> {
  await applySqliteSessionEntryReplacementProjection(
    {
      ...params,
      sessionKeys: [params.sessionKey, ...params.previousSessionKeys],
      afterCommitted: params.afterCommitted
        ? (_result, context) => params.afterCommitted!(context)
        : undefined,
      update: () => ({
        result: undefined,
        replacements: [
          {
            sessionKey: params.sessionKey,
            entry: params.entry,
            ...(params.previousSessionKeys.length
              ? { previousSessionKeys: params.previousSessionKeys }
              : {}),
          },
        ],
      }),
    },
    (replacements) => [...(replacements ?? [])],
    params,
  );
}

export async function applySessionEntryExactReplacements<T>(params: {
  memberSourceRoleImport?: SessionEntryReplacementCommit["memberSourceRoleImport"];
  consumePendingReset?: boolean;
  assertCommitAllowed?: () => void;
  activeSessionKey?: string;
  agentId?: string;
  requireWriteSuccess?: boolean;
  sessionKeys?: readonly string[];
  includeSessionWindowOwner?: string;
  skipMaintenance?: boolean;
  storePath: string;
  update: (
    entries: SessionEntryReplacementSnapshot[],
  ) => Promise<SessionEntryReplacementUpdate<T>> | SessionEntryReplacementUpdate<T>;
}): Promise<T> {
  return await applySqliteSessionEntryReplacementProjection(params, (replacements) =>
    [...(replacements ?? [])].map(({ entry, sessionKey }) => ({
      archiveUndo: { kind: "invalidate" },
      entry,
      sessionKey,
    })),
  );
}

export async function settleSessionEntryExactReplacements(params: {
  agentId: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  storePath: string;
  sessionKeys: readonly string[];
  assertCommitAllowed: () => void;
  update: (entries: SessionEntryReplacementSnapshot[]) => Iterable<SessionEntryReplacement>;
}): Promise<ReadonlySet<string>> {
  const committed = new Set<string>();
  await applySqliteSessionEntryReplacementProjection(
    {
      ...params,
      skipChangedExactRows: true,
      onCommittedEntries: (entries) => {
        for (const key of entries.keys()) {
          committed.add(key);
        }
      },
      update: (entries) => {
        params.signal?.throwIfAborted();
        return { result: undefined, replacements: params.update(entries) };
      },
    },
    (replacements) =>
      [...(replacements ?? [])].map(({ entry, sessionKey }) => ({
        archiveUndo: { kind: "invalidate" },
        entry,
        sessionKey,
      })),
  );
  return committed;
}

export async function applySessionEntryCanonicalReplacements<T>(
  params: ReplacementProjectionParams<T, SessionEntryCanonicalReplacement>,
): Promise<T> {
  return await applySqliteSessionEntryReplacementProjection(
    {
      ...params,
      ...(params.sessionKeys
        ? {
            sessionKeys: uniqueStrings(params.sessionKeys.map((key) => key.trim()).filter(Boolean)),
          }
        : {}),
    },
    (replacements) =>
      [...(replacements ?? [])].map((replacement) => {
        const normalized: SessionEntryCanonicalReplacement = {
          entry: replacement.entry,
          previousSessionKeys: uniqueStrings(
            replacement.previousSessionKeys.map((key) => key.trim()).filter(Boolean),
          ),
          sessionKey: replacement.sessionKey.trim(),
        };
        if (replacement.archiveUndo) {
          normalized.archiveUndo = replacement.archiveUndo;
        }
        return normalized;
      }),
  );
}
