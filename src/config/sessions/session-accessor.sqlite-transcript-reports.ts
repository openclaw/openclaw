import path from "node:path";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { formatErrorMessage } from "../../infra/errors.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../../infra/sqlite-worker-identity.js";
import type { SqliteWorkerStore } from "../../infra/sqlite-worker-store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  attachSessionTranscriptRunId,
  readSessionTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { toAgentExecutionConstraints } from "../../state/openclaw-agent-execution-scope.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { openOpenClawAgentSqliteWorkerStore } from "../../state/openclaw-agent-worker-store.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptAppendRefusal,
} from "./session-accessor.sqlite-contract.js";
import { publishSessionEntryWorkerMetadataInvalidation } from "./session-accessor.sqlite-entry-cache.js";
import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import { prepareSessionEntryReplacementDatabase } from "./session-accessor.sqlite-replacement-worker.js";
import {
  captureLifecycleDatabaseScope,
  assertSqliteTranscriptWriteIdentity,
  prepareSqliteScope,
  resolveSqliteScope,
  resolveSqliteWriteAdmissionScope,
  runExclusiveSqliteSessionWrite,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { prepareTranscriptMessageAppend } from "./session-accessor.sqlite-transcript-message-append.js";
import { prepareCustomTranscriptReport } from "./session-accessor.sqlite-transcript-reports.kernel.js";
import type {
  CustomMessageReport,
  AbortedSessionTranscriptPartial,
  AbortedSessionTranscriptPartialResult,
  TranscriptReport,
  TranscriptReportCommit,
  TranscriptReportWorkerOperations,
} from "./session-accessor.sqlite-transcript-reports.types.js";
import type { TranscriptReportWorkerTarget } from "./session-accessor.sqlite-transcript-reports.worker.js";
import { resolveTranscriptAppendRefusal } from "./session-accessor.sqlite-transcript-write-guard.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { withMemoryReportWorker } from "./session-actor-transcript-reports.js";
import { assertSessionEntryCurrentAdmission } from "./session-entry-current-admission.js";
import type { SessionEntryCurrentCheck } from "./session-entry-current.types.js";
import {
  assertSessionStoreReadCandidate,
  captureSessionStoreCandidateIdentities,
} from "./session-store-read-candidates.js";
import { captureSessionStoreReadCandidates } from "./session-store-target-inventory.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { startSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { parseTranscriptAppendRefusal } from "./session-transcript-writer-claim-error.js";
import { applyAssistantDeliveryDirectives } from "./transcript-assistant-delivery.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWriterFence,
} from "./transcript-write-context.js";

const log = createSubsystemLogger("sessions/transcript-reports");

async function settleReportOperation<T>(
  operation: () => Promise<T>,
  cleanup: () => Promise<void>,
): Promise<T> {
  let result: Result<T, unknown>;
  try {
    result = ok(await operation());
  } catch (error) {
    result = err(error);
  }
  try {
    await cleanup();
  } catch (error) {
    if (!result.ok) {
      throw createSqliteLifecycleAggregateError(
        [result.error, error],
        "Transcript report and cleanup failed",
        result.error,
      );
    }
    try {
      log.warn(`Transcript report completed before cleanup failed: ${formatErrorMessage(error)}`);
    } catch {
      // Diagnostics cannot replace a committed result with a replayable failure.
    }
  }
  if (!result.ok) {
    throw result.error;
  }
  return result.value;
}

async function withReportWorker<T>(
  scope: SessionTranscriptWriteScope,
  run: (
    operation: Pick<SqliteWorkerStore<TranscriptReportWorkerOperations>, "execute">,
    assertCurrent: () => void,
    publish: (
      result: Pick<
        TranscriptReportCommit,
        "projectionNeedsReconcile" | "sessionEntryChanged" | "entry" | "fullEntry"
      >,
    ) => void,
    requireColdRestore: () => never,
  ) => Promise<Result<T, TranscriptAppendRefusal>>,
  sessionEntryCurrent?: SessionEntryCurrentCheck,
): Promise<Result<T, TranscriptAppendRefusal>> {
  let coldSelection: SessionTranscriptColdError | undefined;
  const sessionId = scope.sessionId;
  const requireColdRestore = (): never => {
    coldSelection = new SessionTranscriptColdError(sessionId);
    throw coldSelection;
  };
  const assertCaller = captureOwnedTranscriptWriteAssertion(scope);
  const authority = { assertCurrent: assertCaller, authorize: assertCaller };
  const namespace = captureSessionActorStorageOwner(scope, authority);
  if (namespace) {
    if (sessionEntryCurrent) {
      throw new Error("A file session source cannot authorize a memory transcript report");
    }
    const result = await withSessionActorStorage(
      scope,
      {
        authority,
        lifetime: { assertCurrent: assertCaller, assertReadable: assertCaller },
      },
      (memory) =>
        withMemoryReportWorker(scope, memory, (...args) => run(...args, requireColdRestore)),
    );
    if (result) {
      return result;
    }
    const refusal = resolveTranscriptAppendRefusal(
      undefined,
      {
        agentId: namespace.agentId,
        path: namespace.path,
        sessionKey: scope.sessionKey ?? "",
        sessionId: scope.sessionId ?? "",
      },
      scope,
    )!;
    if (scope.expectedWriterRunId !== undefined) {
      throw new SessionTranscriptWriterClaimReboundError(refusal);
    }
    return err(refusal);
  }
  // Preserve the logical target for live authority and pin the physical owner before yielding.
  const fenced = withOwnedSessionTranscriptWriterFence({
    ...scope,
    ...(scope.storePath ? { storePath: path.resolve(scope.storePath) } : {}),
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  });
  const assertOwned = captureOwnedTranscriptWriteAssertion(fenced);
  assertSqliteTranscriptWriteIdentity(fenced);
  assertOwned();
  const fence = {
    expectedLifecycleRevision: fenced.expectedLifecycleRevision,
    expectedWriterRunId: fenced.expectedWriterRunId,
    expectedOwner: fenced.expectedOwner && { ...fenced.expectedOwner },
  };
  const source = sessionEntryCurrent?.source;
  const storePath =
    fenced.storePath ??
    resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteScope(fenced)));
  const candidates = captureSessionStoreReadCandidates(storePath);
  const identities = captureSessionStoreCandidateIdentities(candidates);
  const sourceIdentity = source ? readDatabasePathIdentitySync(source.path) : undefined;
  const assertSourceCurrent = () => {
    if (!source) {
      return;
    }
    assertExistingDatabaseIdentity(
      source.path,
      `file:${source.databaseIdentity}`,
      source.databaseBirthtime,
    );
  };
  assertSourceCurrent();
  const targetScope = { ...fenced, storePath };
  const admission = resolveSqliteWriteAdmissionScope(targetScope);
  const prepare = async () => {
    const resolved = captureLifecycleDatabaseScope({
      ...(await prepareSqliteScope(targetScope)),
      sessionId: fenced.sessionId,
    });
    if (admission && resolved.path !== admission.path) {
      throw new Error("Transcript report preparation changed its reserved database path");
    }
    const databaseOptions = toDatabaseOptions(resolved);
    const options = { ...databaseOptions, path: resolveOpenClawAgentSqlitePath(databaseOptions) };
    const physicalPath = assertSessionStoreReadCandidate(options.path, candidates);
    if (
      source &&
      (resolved.sessionKey !== source.sessionKey ||
        databaseOptions.agentId !== source.agentId ||
        physicalPath !== sourceIdentity?.canonicalPath)
    ) {
      throw new Error("Transcript report target differs from its session source restriction");
    }
    const identity = identities.get(physicalPath) ?? readDatabasePathIdentitySync(options.path);
    if (!identities.has(physicalPath) && identity.key.startsWith("file:")) {
      throw new Error("Transcript report target appeared after source capture");
    }
    const assertTargetCurrent = () => {
      assertSourceCurrent();
      assertSessionStoreReadCandidate(options.path, candidates);
      if (identity.key.startsWith("file:")) {
        assertExistingDatabaseIdentity(options.path, identity.key, identity.birthtime);
      }
      assertOwned();
    };
    assertTargetCurrent();
    const operate = async () => {
      assertTargetCurrent();
      const execution = captureOpenClawAgentDatabaseExecution(
        options,
        toAgentExecutionConstraints(identity),
      );
      const assertCurrent = () => {
        execution.assertCurrent();
        assertTargetCurrent();
      };
      const { env: _env, ...workerResolved } = resolved;
      const target: TranscriptReportWorkerTarget = {
        resolved: workerResolved,
        sessionEntryCurrentSource: sessionEntryCurrent?.source,
        fence,
      };
      try {
        const result = await settleReportOperation(
          async () => {
            await prepareSessionEntryReplacementDatabase(options, assertCurrent, execution);
            assertCurrent();
            const databaseIdentity = execution.fileIdentity?.physicalIdentity;
            if (!databaseIdentity) {
              throw new Error("Transcript report has no prepared native database identity");
            }
            const worker =
              await openOpenClawAgentSqliteWorkerStore<TranscriptReportWorkerOperations>(
                options,
                { execution },
                {
                  moduleUrl: resolveRuntimeWorkerUrl(
                    runtimeProcessEntrypoints.sessionTranscriptReports,
                  ),
                  input: target,
                  assertAdmission: (request) => {
                    const admitted =
                      request.stage === "transaction" || request.stage === "commit"
                        ? assertSessionEntryCurrentAdmission(request, sessionEntryCurrent)
                        : request;
                    return admitted;
                  },
                },
              );
            return settleReportOperation(
              () =>
                worker.run(
                  (operation) =>
                    run(
                      operation,
                      assertCurrent,
                      (publication) => {
                        if (publication.sessionEntryChanged) {
                          publishSessionEntryWorkerMetadataInvalidation({
                            agentId: resolved.agentId,
                            storePath: execution.path,
                            databaseIdentity,
                            sessionKey: resolved.sessionKey,
                            entry: publication.entry,
                            fullEntry: publication.fullEntry,
                          });
                        }
                        if (publication.projectionNeedsReconcile) {
                          startSessionTranscriptIndexReconcile({
                            ...options,
                            preferredSessionId: resolved.sessionId,
                          });
                        }
                      },
                      requireColdRestore,
                    ),
                  assertCurrent,
                ),
              () => worker.close(),
            );
          },
          () => execution.release(),
        );
        if (!result.ok && fenced.expectedWriterRunId !== undefined) {
          throw new SessionTranscriptWriterClaimReboundError(result.error);
        }
        return result;
      } catch (error) {
        // Preserve the stored-JSON error contract across the broker serialization boundary.
        if (error instanceof Error && error.name === "SyntaxError") {
          throw new SyntaxError(error.message, { cause: error });
        }
        throw error;
      }
    };
    const enqueue = () =>
      runExclusiveSqliteSessionWrite(admission ?? resolved, operate, "session.transcript.report");
    try {
      return admission ? await operate() : await enqueue();
    } catch (error) {
      // The cold writer cannot admit an arbitrary current-entry predicate.
      if (!coldSelection || error !== coldSelection || source) {
        throw error;
      }
      // Restoration takes its own writer reservation. Release this one first, then
      // prepare against the original physical target before calling the selector.
      return async (): Promise<Result<T, TranscriptAppendRefusal>> => {
        const { restoreSessionColdTranscript } = await import("./session-cold-storage.js");
        try {
          await restoreSessionColdTranscript(
            { ...fenced, storePath: options.path, agentId: resolved.agentId },
            assertTargetCurrent,
            { target: resolved },
            {
              kind: "locked",
              agentId: resolved.agentId,
              sessionKey: resolved.sessionKey,
              sources: [],
              fence,
            },
          );
        } catch (restoreError) {
          if (
            restoreError instanceof SessionTranscriptWriterClaimReboundError &&
            fenced.expectedWriterRunId === undefined
          ) {
            const refusal = parseTranscriptAppendRefusal(restoreError.cause);
            if (refusal) {
              return err(refusal);
            }
          }
          throw restoreError;
        }
        return enqueue();
      };
    }
  };
  const result = admission
    ? await runExclusiveSqliteSessionWrite(admission, prepare, "session.transcript.report")
    : await prepare();
  return typeof result === "function" ? result() : result;
}

/** Fills a hot transcript only when its settled registered producer left no authoritative answer. */
export async function appendAbortedSessionTranscriptPartial(
  scope: SessionTranscriptWriteScope & { sessionId: string },
  partial: AbortedSessionTranscriptPartial & {
    config?: import("../types.openclaw.js").OpenClawConfig;
  },
): Promise<Result<AbortedSessionTranscriptPartialResult, TranscriptAppendRefusal>> {
  const publicationScope = {
    ...scope,
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  };
  const { config, ...input } = partial;
  const preparedMessage = prepareTranscriptMessageAppend({
    message: attachSessionTranscriptRunId(partial.message, partial.runId),
    config,
  });
  if (!preparedMessage || preparedMessage.persistedMessage.role !== "assistant") {
    throw new Error("Aborted partial requires prepared assistant storage bytes");
  }
  const settlement = await withReportWorker(
    publicationScope,
    async (operation, _assertCurrent, publish) => {
      const result = await operation.execute({
        type: "abortedPartial",
        input: { ...input, message: preparedMessage.persistedMessage, preparedMessage },
      });
      if (!result.ok) {
        return result;
      }
      const receipt = result.value.abortedPartial;
      if (!receipt) {
        throw new Error("Aborted partial worker returned no settlement receipt");
      }
      publish(result.value);
      return ok(receipt);
    },
  );
  if (settlement.ok && !settlement.value.skipped && settlement.value.append.appended) {
    const { append, lifecycleRevision, messageSeq } = settlement.value;
    await publishTranscriptUpdate(publicationScope, {
      lifecycleRevision,
      messageSeq,
      message: append.message,
      messageId: append.messageId,
      runId: input.runId,
    });
  }
  return settlement;
}

/** Reads the latest matching custom report from the active branch in one snapshot. */
export async function readLatestSessionTranscriptReport(
  scope: SessionTranscriptWriteScope,
  customTypes: readonly string[],
): Promise<Result<CustomMessageReport | undefined, TranscriptAppendRefusal>> {
  const selectedTypes = [...customTypes];
  const assertCaller = captureOwnedTranscriptWriteAssertion(scope);
  const authority = { assertCurrent: assertCaller, authorize: assertCaller };
  const namespace = captureSessionActorStorageOwner(scope, authority);
  const selected = namespace
    ? { ...scope, agentId: namespace.agentId, storePath: namespace.path }
    : scope;
  const inherited = withOwnedSessionTranscriptWriterFence(selected);
  const target = {
    ...inherited,
    env: captureSessionTranscriptStorageEnvironment(inherited.env ?? process.env),
    ...(scope.expectedOwner ? { expectedOwner: { ...scope.expectedOwner } } : {}),
    ...(scope.expectedWriterRunId !== undefined
      ? { expectedWriterRunId: scope.expectedWriterRunId }
      : {}),
    ...(scope.expectedLifecycleRevision !== undefined
      ? { expectedLifecycleRevision: scope.expectedLifecycleRevision }
      : {}),
  };
  assertSqliteTranscriptWriteIdentity(target);
  const assertCurrent = captureOwnedTranscriptWriteAssertion(target);
  assertCurrent();
  let result: Result<CustomMessageReport | undefined, TranscriptAppendRefusal>;
  if (namespace) {
    const readAuthority = { assertCurrent, authorize: assertCurrent };
    const read = await withSessionActorStorage(
      target,
      { authority: readAuthority, lifetime: { assertCurrent, assertReadable: assertCurrent } },
      async (
        binding,
      ): Promise<Result<CustomMessageReport | undefined, TranscriptAppendRefusal>> => {
        const prepared = await binding.actor.storage.read(
          {
            type: "session.report.prepare",
            input: {
              scope: { ...target, agentId: binding.agentId, storePath: binding.path },
              selection: { kind: "custom", customTypes: selectedTypes },
            },
          },
          binding.authority,
        );
        return prepared.ok ? ok(prepared.value.facts.latest) : prepared;
      },
    );
    result =
      read ??
      err(
        resolveTranscriptAppendRefusal(
          undefined,
          {
            agentId: namespace.agentId,
            sessionId: target.sessionId,
            sessionKey: target.sessionKey ?? "",
          },
          target,
        )!,
      );
  } else {
    const resolved = captureLifecycleDatabaseScope({
      ...(await prepareSqliteScope(target)),
      sessionId: target.sessionId,
    });
    assertCurrent();
    const { env: _env, ...workerResolved } = resolved;
    result = await withSessionHistoryWorkerDatabase(toDatabaseOptions(resolved), async (reader) => {
      const read = await reader.readLatestReport({
        env: target.env,
        resolved: workerResolved,
        fence: {
          expectedLifecycleRevision: target.expectedLifecycleRevision,
          expectedWriterRunId: target.expectedWriterRunId,
          expectedOwner: target.expectedOwner,
        },
        customTypes: selectedTypes,
      });
      reader.assertCurrent();
      return read;
    });
  }
  assertCurrent();
  if (!result.ok && target.expectedWriterRunId !== undefined) {
    throw new SessionTranscriptWriterClaimReboundError(result.error);
  }
  return result;
}

/** Selects and appends one report against the same authoritative branch revision. */
export async function appendSessionTranscriptReport(
  scope: SessionTranscriptWriteScope,
  report: TranscriptReport,
  options?: {
    sessionEntryCurrent?: SessionEntryCurrentCheck;
  },
): Promise<Result<void, TranscriptAppendRefusal>> {
  if (report.kind === "assistant") {
    const preparedMessage = prepareTranscriptMessageAppend({
      message: applyAssistantDeliveryDirectives(report.message),
    });
    if (!preparedMessage) {
      throw new Error("Assistant report requires prepared transcript storage bytes");
    }
    const input = { ...report, message: preparedMessage.persistedMessage, preparedMessage };
    const publicationScope = {
      ...scope,
      env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
    };
    return withReportWorker(
      publicationScope,
      async (operation, _assertCurrent, publish) => {
        const result = await operation.execute({ type: "assistant", input });
        if (!result.ok) {
          return result;
        }
        publish(result.value);
        if (result.value.assistantUpdate) {
          await publishTranscriptUpdate(publicationScope, {
            ...result.value.assistantUpdate,
            message: input.message,
            runId: readSessionTranscriptRunId(input.message),
          });
        }
        return ok(undefined);
      },
      options?.sessionEntryCurrent,
    );
  }
  const selection = {
    kind: report.kind,
    customTypes: [...report.customTypes],
  };
  const selectReport = report.selectReport;
  return withReportWorker(
    scope,
    async (operation, assertCurrent, publish, requireColdRestore) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const prepared = await operation.execute({ type: "prepare", input: selection });
        assertCurrent();
        if (!prepared.ok) {
          return prepared;
        }
        if (prepared.value === "cold") {
          if (attempt > 0) {
            throw new SessionTranscriptColdError(scope.sessionId);
          }
          return requireColdRestore();
        }
        if (prepared.value.suppressed) {
          return ok(undefined);
        }
        const selected = selectReport(prepared.value.latest);
        assertCurrent();
        if (!selected) {
          return ok(undefined);
        }
        const input = prepareCustomTranscriptReport(selected, prepared.value.appendParentId);
        assertCurrent();
        const result = await operation.execute({ type: "append", input });
        if (!result.ok) {
          return result;
        }
        if (result.value.committed) {
          publish(result.value);
          return ok(undefined);
        }
        // Only a proven no-write revision mismatch permits another selection; errors never replay.
      }
      throw new Error("Session transcript kept changing while selecting its report");
    },
    options?.sessionEntryCurrent,
  );
}
