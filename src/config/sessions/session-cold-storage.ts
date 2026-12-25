import path from "node:path";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { iterateProjectedAgentRunSessionKeys } from "../../infra/agent-run-projection.js";
import { buildProjectedAgentRunIndex } from "../../infra/agent-run-registry.js";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { tryWithSessionColdFileUnlink } from "../../infra/session-cold-backup-custody.js";
import { readDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  collectSessionControllerTargets,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import { runQueuedStoreWrite, type StoreWriterQueue } from "../../shared/store-writer-queue.js";
import {
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import {
  resolveOpenClawStateDirForDatabasePath,
  resolveOpenClawStateSqlitePath,
} from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { preparePersonalSessionPins } from "../../state/user-preferences-session-pins.js";
import type { OpenClawConfig } from "../types.js";
import type {
  SessionColdBatchInput,
  SessionColdCleanupCursor,
} from "./session-accessor.sqlite-archive-types.js";
import { prepareSqliteColdArchiveBatch } from "./session-accessor.sqlite-archive.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import {
  prepareSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { withSqliteMutationWorkerLifetime } from "./session-accessor.sqlite-worker-request.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import type { SessionColdRestorationGuard } from "./session-cold-storage-guard.types.js";
import { runColdMutation } from "./session-cold-storage-mutation.js";
import type { SessionColdReadPreparation } from "./session-cold-storage-read.js";
import {
  sessionDetachmentHasAdmission,
  type SessionDetachmentCursor,
} from "./session-cold-storage-selection.js";
import { prepareSessionColdStorageTargets } from "./session-cold-storage-targets.js";
import { SESSION_DETACH_BATCH_SIZE } from "./session-cold-storage.types.js";
import type {
  SessionColdBatchOptions,
  SessionColdBatchResult,
  SessionColdMaintenanceResult,
  SessionColdMutationResult,
  SessionColdSource,
} from "./session-cold-storage.types.js";
import { reconcileSessionTranscriptIndexes } from "./session-transcript-reconcile.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import {
  parseTranscriptAppendRefusal,
  SessionTranscriptWriterClaimReboundError,
} from "./session-transcript-writer-claim-error.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import {
  resolveMaintenanceConfigFromInput,
  resolveSessionColdStorageConfig,
} from "./store-maintenance.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

const operations = new Map<string, StoreWriterQueue>();
const cleanupCursors = new Map<string, SessionColdCleanupCursor>();
const cleanupScans = new Map<
  string,
  { identity: string; fingerprint: string; idleUntil?: number }
>();
const pendingSweeps = new Map<string, { sessionId: string; afterSeq?: number; maxRows: number }>();
const detachCursors = new Map<string, SessionDetachmentCursor>();
const log = createSubsystemLogger("session-cold-storage");
const oversizedUntil = new Map<string, number>();
const textFailedUntil = new Map<string, number>();
let nextStore = 0;
const restoredUntil = new Map<string, number>();
const RESTORE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSCRIPTS_PER_PASS = 128;
const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const MAX_SWEEP_UNITS_PER_BATCH = 512;
const CLEANUP_IDLE_RESCAN_MS = 6 * 60 * 60 * 1000;

function workerDatabaseOptions(options: OpenClawAgentDatabaseOptions) {
  const sourceEnv = options.env ?? process.env;
  return {
    agentId: options.agentId,
    path: resolveOpenClawAgentSqlitePath(options),
    env: {
      ...captureSessionTranscriptStorageEnvironment(sourceEnv),
      OPENCLAW_STATE_DIR: resolveOpenClawStateDirForDatabasePath(
        options.database?.path ?? resolveOpenClawStateSqlitePath(sourceEnv),
      ),
    },
  };
}

async function archiveSessionColdBatch(
  options: SessionColdBatchOptions,
): Promise<SessionColdBatchResult> {
  const storePath = resolveOpenClawAgentSqlitePath(options.databaseOptions);
  const source = { readIdentity: options.readIdentity, readCustody: options.readCustody };
  const assertCurrent = () => {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
  };
  return runQueuedStoreWrite({
    queues: operations,
    storePath,
    label: "session.cold.archive",
    signal: options.signal,
    fn: async () => {
      assertCurrent();
      const databaseOptions = workerDatabaseOptions(options.databaseOptions);
      const now = Date.now();
      const storeIdentity = [
        source.readIdentity.key,
        source.readIdentity.birthtime,
        source.readIdentity.canonicalPath,
      ].join("\0");
      const scan = cleanupScans.get(storePath);
      const idleFingerprint =
        scan?.identity === storeIdentity && scan.idleUntil !== undefined && scan.idleUntil > now
          ? scan.fingerprint
          : undefined;
      if (
        !getDatabaseEngineInput("agent") &&
        options.detachBeforeMs === undefined &&
        !pendingSweeps.has(storePath)
      ) {
        const idle = await withSessionHistoryWorkerDatabase(
          { ...databaseOptions, ...source },
          async (owner) => {
            const result = await owner
              .isColdStoreIdle(
                {
                  env: databaseOptions.env,
                  beforeMs: options.beforeMs,
                  cleanupIdleFingerprint: idleFingerprint,
                  deferIdlePageReclamation: options.deferIdlePageReclamation === true,
                },
                options.signal,
              )
              .catch((error: unknown) => {
                // A busy reader can't rule out work. Leave selection to the archive process.
                if (
                  error instanceof WorkerTaskError &&
                  (error.code === "overloaded" || error.code === "timeout")
                ) {
                  return false;
                }
                throw error;
              });
            owner.assertCurrent();
            return result;
          },
        );
        assertCurrent();
        if (idle) {
          return {
            archivedTranscripts: 0,
            externalizedTranscripts: 0,
            envelopeBytes: 0,
            attemptedTranscripts: 0,
          };
        }
      }
      const cooled = new Set<string>();
      cleanupScans.delete(storePath);
      for (const cache of [restoredUntil, oversizedUntil, textFailedUntil]) {
        for (const [key, until] of cache) {
          if (until <= now) {
            cache.delete(key);
          } else if (key.startsWith(`${storePath}\0`)) {
            cooled.add(key.slice(storePath.length + 1));
          }
        }
      }
      const input: SessionColdBatchInput & { source: SessionColdSource } = {
        cleanupCursor: cleanupCursors.get(storePath),
        cleanupIdleFingerprint: idleFingerprint,
        source,
        databaseOptions,
        admissionIdentities: [
          ...(collectSessionControllerTargets(undefined, options.ownerStorePath).get(
            options.ownerStorePath,
          ) ?? []),
        ],
        liveSessionKeys: [...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex())],
        cooledSessionIds: [...cooled],
        beforeMs: options.beforeMs,
        detachBeforeMs: options.detachBeforeMs,
        detachCursor: detachCursors.get(storePath),
        maxTranscripts: options.maxTranscripts,
        maxBytes: options.maxBytes,
      };
      const prepareBatch = () =>
        withSqliteMutationWorkerLifetime(
          input.databaseOptions,
          async ({ assertCurrent: assertRequestCurrent, signal, commitGate }) => {
            const prepared = await prepareSqliteColdArchiveBatch(
              input,
              () => {
                assertRequestCurrent();
                assertCurrent();
              },
              signal,
              commitGate,
            );
            assertRequestCurrent();
            assertCurrent();
            return prepared;
          },
          options.signal,
        );
      let [batch] = await prepareBatch();
      if (batch?.needsReconcile) {
        await reconcileSessionTranscriptIndexes({
          ...input.databaseOptions,
          assertCurrent,
          signal: options.signal,
        });
        [batch] = await prepareBatch();
      }
      assertCurrent();
      if (!batch) {
        throw new Error("Cold archive worker returned no prepared batch");
      }
      for (const { sessionId, lowerBoundBytes } of batch.oversizedTranscripts) {
        oversizedUntil.set(`${storePath}\0${sessionId}`, Date.now() + RESTORE_COOLDOWN_MS);
        log.warn("Transcript remains in SQLite because one event exceeds the 64 MiB chunk limit", {
          agentId: input.databaseOptions.agentId,
          sessionId,
          lowerBoundBytes,
        });
      }
      const included = [
        ...batch.prepared.map((item) => item.plan.sessionId),
        ...batch.externalizations.map((item) => item.archive.session_id),
      ];
      const result = { archivedTranscripts: 0, externalizedTranscripts: 0 };
      for (const item of [
        ...batch.prepared.map((prepared) => ({ prepared: [prepared], externalizations: [] })),
        ...batch.externalizations.map((archive) => ({ prepared: [], externalizations: [archive] })),
      ]) {
        const committed = await runColdMutation(
          {
            kind: "cold-batch",
            databaseOptions: input.databaseOptions,
            prepared: item.prepared,
            externalizations: item.externalizations,
            beforeMs: options.beforeMs,
            protectionKeys: batch.protectionKeys,
            liveSessionKeys: input.liveSessionKeys,
          },
          source,
          () => {
            assertCurrent();
            const admissions = collectSessionControllerTargets(
              undefined,
              options.ownerStorePath,
            ).get(options.ownerStorePath);
            if (
              [
                ...(admissions ?? []),
                ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
              ].some((identity) =>
                batch.protectionKeys.includes(normalizeStoreSessionKey(identity)),
              ) ||
              included.some(
                (id) =>
                  admissions?.has(id) ||
                  (restoredUntil.get(`${storePath}\0${id}`) ?? 0) > Date.now(),
              )
            ) {
              throw new Error("Transcript became active; cold archival was canceled");
            }
          },
          options.signal,
        );
        result.archivedTranscripts += committed.archivedTranscripts;
        result.externalizedTranscripts += committed.externalizedTranscripts;
        options.onCommitted?.({
          archivedTranscripts: committed.archivedTranscripts,
          externalizedTranscripts: committed.externalizedTranscripts,
        });
      }
      const pendingSweep = pendingSweeps.get(storePath);
      const sweepIds = new Set([
        ...(pendingSweep ? [pendingSweep.sessionId] : []),
        ...included,
        ...batch.cleanupSessionIds,
      ]);
      const cleanupBudget = { deferredMs: 0 };
      let remainingSweepUnits = MAX_SWEEP_UNITS_PER_BATCH;
      for (const sessionId of sweepIds) {
        const resume = pendingSweep?.sessionId === sessionId ? pendingSweep : undefined;
        let afterSeq = resume ? resume.afterSeq : -1;
        let maxRows = resume?.maxRows ?? 256;
        let complete = false;
        while (remainingSweepUnits > 0) {
          remainingSweepUnits--;
          const swept = await runColdMutation(
            {
              kind: "cold-sweep",
              databaseOptions: input.databaseOptions,
              sessionId,
              afterSeq,
              maxRows,
            },
            source,
            assertCurrent,
            options.signal,
            { cleanupBudget },
          );
          const unit = swept.sweep!;
          if (unit.done) {
            complete = true;
            break;
          }
          if (unit.rows === 0 || unit.phaseComplete) {
            if (afterSeq === undefined) {
              complete = true;
              break;
            }
            afterSeq = undefined;
          } else if (afterSeq !== undefined) {
            afterSeq = unit.afterSeq;
          }
          if (unit.rows > 0) {
            maxRows = Math.max(
              1,
              Math.min(256, Math.floor((unit.rows * 20) / Math.max(1, unit.elapsedMs))),
            );
          }
        }
        if (!complete) {
          pendingSweeps.set(storePath, { sessionId, afterSeq, maxRows });
          break;
        }
        pendingSweeps.delete(storePath);
      }
      const cleanupMarks =
        batch.installCleanupMarks || batch.cleanupMarkVerdicts.length > 0
          ? { install: batch.installCleanupMarks, verdicts: batch.cleanupMarkVerdicts }
          : undefined;
      const deferIdlePages = options.deferIdlePageReclamation && !pendingSweep;
      if (
        included.length > 0 ||
        batch.cleanupSessionIds.length > 0 ||
        (batch.freePages > 0 && !deferIdlePages) ||
        cleanupMarks
      ) {
        await runColdMutation(
          {
            kind: "cold-maintain",
            databaseOptions: input.databaseOptions,
            ...(cleanupMarks ? { cleanupMarks } : {}),
          },
          source,
          assertCurrent,
          options.signal,
          { cleanupBudget },
        );
      }
      assertCurrent();
      if (batch.cleanupCursor) {
        cleanupCursors.set(storePath, batch.cleanupCursor);
      } else {
        cleanupCursors.delete(storePath);
      }
      const fingerprint = batch.cleanupFingerprint;
      if (
        fingerprint !== undefined &&
        included.length === 0 &&
        batch.cleanupSessionIds.length === 0 &&
        batch.textArchives.length === 0 &&
        !pendingSweeps.has(storePath)
      ) {
        if (batch.cleanupSkipped) {
          if (scan) {
            cleanupScans.set(storePath, scan);
          }
        } else if (
          input.cleanupCursor === undefined ||
          (scan?.identity === storeIdentity &&
            scan.idleUntil === undefined &&
            scan.fingerprint === fingerprint)
        ) {
          cleanupScans.set(storePath, {
            identity: storeIdentity,
            fingerprint,
            ...(batch.cleanupCursor ? {} : { idleUntil: Date.now() + CLEANUP_IDLE_RESCAN_MS }),
          });
        }
      }
      const lastDetach =
        batch.detachCandidates?.length === SESSION_DETACH_BATCH_SIZE
          ? batch.detachCandidates.at(-1)
          : undefined;
      if (lastDetach) {
        detachCursors.set(storePath, lastDetach);
      } else {
        detachCursors.delete(storePath);
      }
      return {
        archivedTranscripts: result.archivedTranscripts,
        externalizedTranscripts: result.externalizedTranscripts,
        detachCandidates: batch.detachCandidates,
        textArchives: batch.textArchives,
        envelopeBytes: batch.envelopeBytes,
        attemptedTranscripts: included.length + batch.oversizedTranscripts.length,
      };
    },
  });
}

async function restoreSessionColdText(
  options: Pick<
    SessionColdBatchOptions,
    "databaseOptions" | "readIdentity" | "readCustody" | "assertCurrent" | "signal"
  >,
  archives: NonNullable<SessionColdBatchResult["textArchives"]>,
): Promise<void> {
  const databaseOptions = workerDatabaseOptions(options.databaseOptions);
  const storePath = databaseOptions.path;
  const assertCurrent = () => {
    options.signal?.throwIfAborted();
    options.assertCurrent?.();
  };
  for (const archive of archives) {
    try {
      await runQueuedStoreWrite({
        queues: operations,
        storePath,
        label: "session.cold.text",
        signal: options.signal,
        fn: () =>
          runColdMutation(
            { kind: "cold-text", databaseOptions, sessionId: archive.session_id, archive },
            { readIdentity: options.readIdentity, readCustody: options.readCustody },
            assertCurrent,
            options.signal,
          ),
      });
    } catch (error) {
      assertCurrent();
      textFailedUntil.set(`${storePath}\0${archive.session_id}`, Date.now() + RESTORE_COOLDOWN_MS);
      log.warn("Archived chat stays out of search because its text could not be read", {
        agentId: databaseOptions.agentId,
        sessionId: archive.session_id,
        error: String(error),
      });
    }
  }
}

export class SessionColdTurnReboundError extends Error {
  constructor(readonly result: NonNullable<SessionColdMutationResult["turnRebound"]>) {
    super("Session changed before cold transcript restoration");
    this.name = "SessionColdTurnReboundError";
  }
}

export class SessionColdSourceReboundError extends Error {
  constructor(readonly refusal: NonNullable<SessionColdMutationResult["refusedSource"]>) {
    super("Session source changed before cold transcript restoration");
    this.name = "SessionColdSourceReboundError";
  }
}

export async function restoreSessionColdTranscript(
  scope: SessionTranscriptReadScope,
  assertCurrent?: () => void,
  preparation?: SessionColdReadPreparation | Pick<SessionColdReadPreparation, "target">,
  guard?: SessionColdRestorationGuard,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const memory = captureSessionActorStorageOwner(
    {
      ...scope,
      storePath: scope.storePath ?? preparation?.target.path,
    },
    { assertCurrent: () => assertCurrent?.(), authorize: () => assertCurrent?.() },
  );
  if (memory) {
    memory.authority.assertCurrent();
    memory.binding?.actor.assertReadable();
    return;
  }
  assertCurrent?.();
  if (!preparation || !("readMetadata" in preparation)) {
    const captured = {
      ...scope,
      ...(scope.storePath ? { storePath: path.resolve(scope.storePath) } : {}),
      env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
    };
    const context = captureOpenClawStateReadWorkerContext({ env: captured.env });
    const assertPreparedCurrent = () => {
      signal?.throwIfAborted();
      context.maintenanceScope?.assertAdmission();
      context.admission.assertCurrent();
      assertCurrent?.();
    };
    const target = preparation
      ? { ...preparation.target }
      : await prepareSqliteTranscriptReadScope(captured, signal);
    assertPreparedCurrent();
    const databasePath = resolveOpenClawAgentSqlitePath(toDatabaseOptions(target));
    target.path = databasePath;
    const options = toDatabaseOptions(target);
    const identity = await readDatabasePathIdentity(databasePath);
    assertPreparedCurrent();
    if (!identity.key.startsWith("file:")) {
      return;
    }
    return await withSessionHistoryWorkerDatabase(
      {
        ...options,
        readIdentity: identity,
        readCustody: [
          {
            sourcePath: databasePath,
            candidates: [{ path: databasePath, physicalPath: identity.canonicalPath, identity }],
          },
        ],
      },
      async (owner) => {
        const assertAllowed = () => {
          assertPreparedCurrent();
          owner.assertCurrent();
        };
        return await restoreSessionColdTranscript(
          captured,
          assertAllowed,
          {
            target,
            readMetadata: async () => {
              const metadata = await owner.readColdMetadata(
                {
                  sessionId: target.sessionId,
                  env: captured.env,
                },
                signal,
              );
              const current = await readDatabasePathIdentity(databasePath);
              assertAllowed();
              if (
                current.key !== identity.key ||
                current.canonicalPath !== identity.canonicalPath ||
                current.birthtime !== identity.birthtime
              ) {
                throw new Error(
                  "Session store changed while preparing its metadata. Retry the request.",
                );
              }
              return metadata;
            },
          },
          guard,
          signal,
        );
      },
      sessionStoreLane,
    );
  }
  const resolved = preparation.target;
  const options = toDatabaseOptions(resolved);
  const storePath = resolveOpenClawAgentSqlitePath(options);
  const key = `${storePath}\0${resolved.sessionId}`;
  const initial = await preparation.readMetadata("initial");
  signal?.throwIfAborted();
  assertCurrent?.();
  if (!initial.archive) {
    return;
  }
  await runQueuedStoreWrite({
    queues: operations,
    storePath,
    label: "session.cold.restore",
    signal,
    fn: async () => {
      assertCurrent?.();
      const metadata = await preparation.readMetadata("queued");
      signal?.throwIfAborted();
      assertCurrent?.();
      if (!metadata.archive) {
        return;
      }
      if (
        metadata.source.readIdentity.key !== initial.source.readIdentity.key ||
        metadata.source.readIdentity.birthtime !== initial.source.readIdentity.birthtime ||
        metadata.source.readIdentity.canonicalPath !== initial.source.readIdentity.canonicalPath
      ) {
        throw new Error("Cold transcript metadata changed its owning database while queued");
      }
      cleanupScans.delete(storePath);
      const result = await runColdMutation(
        {
          kind: "cold-restore",
          databaseOptions: workerDatabaseOptions(options),
          sessionId: resolved.sessionId,
          archive: metadata.archive,
          guard,
        },
        initial.source,
        assertCurrent,
        signal,
        { acceptSourceValidation: preparation.acceptSourceValidation },
      );
      if (result.turnRebound) {
        throw new SessionColdTurnReboundError(result.turnRebound);
      }
      if (result.refusedSource) {
        throw new SessionColdSourceReboundError(result.refusedSource);
      }
      if (result.writerRefusal !== undefined) {
        const refusal = parseTranscriptAppendRefusal(result.writerRefusal);
        if (!refusal) {
          throw new Error("Cold transcript writer refusal has an invalid identity");
        }
        throw new SessionTranscriptWriterClaimReboundError(refusal);
      }
      signal?.throwIfAborted();
      assertCurrent?.();
      const now = Date.now();
      for (const [id, until] of restoredUntil) {
        if (until <= now) {
          restoredUntil.delete(id);
        }
      }
      restoredUntil.set(key, now + RESTORE_COOLDOWN_MS);
    },
  });
}

export async function runSessionColdStorageMaintenance(params: {
  config: OpenClawConfig;
  deferIdlePageReclamation?: boolean;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  onProgress?: (progress: SessionColdMaintenanceResult) => void;
}): Promise<SessionColdMaintenanceResult> {
  const result: SessionColdMaintenanceResult = {
    archivedTranscripts: 0,
    externalizedTranscripts: 0,
  };
  const config = resolveSessionColdStorageConfig(params.config.session?.maintenance);
  const maintenance = resolveMaintenanceConfigFromInput(params.config.session?.maintenance);
  const retentionMs = maintenance.mode === "enforce" ? maintenance.resetArchiveRetentionMs : null;
  if (!config.enabled && retentionMs == null) {
    return result;
  }
  const nowMs = Date.now();
  const beforeMs = nowMs - config.afterDays * 24 * 60 * 60 * 1000;
  const { stores, assertCurrent } = await prepareSessionColdStorageTargets(
    params.config,
    params.assertCurrent,
    params.signal,
  );
  assertCurrent();
  const start = stores.length ? nextStore % stores.length : 0;
  nextStore = start + 1;
  let remainingTranscripts = MAX_TRANSCRIPTS_PER_PASS;
  let remainingBytes = MAX_BATCH_BYTES;
  for (const { databaseOptions, ownerStorePath, readIdentity, readCustody } of [
    ...stores.slice(start),
    ...stores.slice(0, start),
  ]) {
    if (retentionMs != null) {
      const { prunePublishedSessionArchivesByRetention } =
        await import("./session-accessor.sqlite-archive-store.js");
      await prunePublishedSessionArchivesByRetention({
        scope: databaseOptions,
        source: { readIdentity, readCustody },
        rules: [
          { reason: "deleted", olderThanMs: retentionMs },
          { reason: "reset", olderThanMs: retentionMs },
        ],
        nowMs,
        assertCurrent,
        signal: params.signal,
      });
    }
    if (!config.enabled || remainingTranscripts <= 0 || remainingBytes <= 0) {
      continue;
    }
    assertCurrent();
    const batch = await archiveSessionColdBatch({
      databaseOptions,
      deferIdlePageReclamation: params.deferIdlePageReclamation,
      readIdentity,
      readCustody,
      ownerStorePath,
      beforeMs,
      detachBeforeMs:
        config.detachArchivedAfterDays === undefined
          ? undefined
          : nowMs - config.detachArchivedAfterDays * 24 * 60 * 60 * 1000,
      maxTranscripts: remainingTranscripts,
      maxBytes: remainingBytes,
      assertCurrent,
      signal: params.signal,
      onCommitted: (committed) => {
        result.archivedTranscripts += committed.archivedTranscripts;
        result.externalizedTranscripts += committed.externalizedTranscripts;
        params.onProgress?.({ ...result });
      },
    });
    assertCurrent();
    if (batch.textArchives?.length) {
      await restoreSessionColdText(
        { databaseOptions, readIdentity, readCustody, assertCurrent, signal: params.signal },
        batch.textArchives,
      );
      assertCurrent();
    }
    if (config.detachArchivedAfterDays !== undefined) {
      const workerOptions = workerDatabaseOptions(databaseOptions);
      const source = { readIdentity, readCustody };
      result.detachedSessions ??= 0;
      if (batch.detachCandidates?.length) {
        const readAdmissions = () => [
          ...(collectSessionControllerTargets(undefined, ownerStorePath).get(ownerStorePath) ?? []),
          ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
        ];
        for (const candidate of batch.detachCandidates) {
          let conflicted = false;
          try {
            const personalPins = await racePromiseWithAbortSignal(
              preparePersonalSessionPins({ env: workerOptions.env }),
              params.signal,
            );
            const key = normalizeStoreSessionKey(candidate.session_key);
            if (
              personalPins.sessionKeys.some((pin) => normalizeStoreSessionKey(pin) === key) ||
              sessionDetachmentHasAdmission(candidate, readAdmissions())
            ) {
              continue;
            }
            const committed = await runSessionMutation({
              diagnosticLabel: "archived-delete",
              scope: ownerStorePath,
              identities: [candidate.session_key, ...candidate.sessionIds],
              assertCurrent,
              signal: params.signal,
              run: () =>
                tryWithSessionColdFileUnlink(() =>
                  runColdMutation(
                    {
                      kind: "cold-detach",
                      databaseOptions: workerOptions,
                      storePath: workerOptions.path,
                      candidate,
                    },
                    source,
                    (operation) => {
                      assertCurrent();
                      if (
                        !personalPins.isCurrent() ||
                        sessionDetachmentHasAdmission(candidate, readAdmissions())
                      ) {
                        conflicted = true;
                        throw new Error("Session protection changed before cold detachment");
                      }
                      if (operation) {
                        personalPins.retainOperation(operation);
                      }
                    },
                    params.signal,
                  ),
                ),
            });
            const acknowledged = committed?.detachedSessions ?? 0;
            if (acknowledged > 0) {
              result.detachedSessions = (result.detachedSessions ?? 0) + acknowledged;
              params.onProgress?.({ ...result });
            }
          } catch (error) {
            assertCurrent();
            if (!conflicted) {
              const message = `Archived session detachment failed: ${String(error)}`;
              result.detachError ??= message;
              log.warn(message);
            }
          }
        }
      }
    }
    remainingTranscripts -= batch.attemptedTranscripts;
    remainingBytes -= batch.envelopeBytes;
    params.onProgress?.({ ...result });
  }
  return result;
}
