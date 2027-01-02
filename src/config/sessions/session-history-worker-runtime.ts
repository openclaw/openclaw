import path from "node:path";
import {
  applyArtifactSummaryWorkerSync,
  isCacheableArtifactSummaryListQuery,
  lookupCachedArtifactDownloadHint,
  prepareArtifactSummaryWorkerSeed,
} from "../../gateway/session-artifact-read.js";
import type { PreparedSessionHistoryReadTarget } from "../../gateway/session-history-read.types.js";
import { prepareGatewaySessionStoreReadSourcesAsync } from "../../gateway/session-utils-store-sources.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  DEFAULT_WORKER_PENDING_TASKS,
} from "../../infra/worker-task-capacity.js";
import { WorkerTaskError } from "../../infra/worker-task-pool.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { getRuntimeConfig } from "../config.js";
import { getCliSessionBinding } from "./cli-session-binding.js";
import type { SessionTranscriptReadScope } from "./session-accessor.js";
import {
  prepareSqliteTranscriptReadScope,
  resolveSqliteScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { prepareSessionTranscriptReadTargetCore } from "./session-accessor.transcript-read-target.js";
import { retainSessionActorAccounting } from "./session-actor-replica.js";
import { readRestoredSessionTranscript } from "./session-cold-storage-read.js";
import { observeSessionHistoryRead } from "./session-history-read-spans.js";
import type {
  SessionHistoryDelta,
  SessionHistorySubagentFacts,
  SessionHistoryWorkerRequest,
  SessionHistoryWorkerResult,
} from "./session-history-types.js";
import { SessionHistoryDeltaPreparationError } from "./session-history-worker-errors.js";
import { readSessionTranscriptAccountingFromReplica } from "./session-transcript-accounting-replica.js";
import type {
  SessionColdMetadataWorkerInput,
  SessionColdMetadataWorkerResult,
} from "./session-transcript-inventory.types.js";
import { isSessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import {
  startSessionTranscriptIndexReconcile,
  waitForSessionTranscriptProjection,
} from "./session-transcript-reconcile.js";
import {
  withSessionHistoryWorkerDatabase,
  type SessionHistoryWorkerDatabase,
} from "./session-transcript-worker-runtime.js";
import type {
  SessionHistoryReadTiming,
  SessionTranscriptHistoryWorkerInput,
} from "./session-transcript-worker.types.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

type ForegroundHistoryResult = SessionHistoryWorkerResult | SessionColdMetadataWorkerResult;

type QueuedHistoryRead = {
  promise: Promise<ForegroundHistoryResult>;
  remainingReaders: number;
  observer?: ReturnType<typeof observeSessionHistoryRead>;
  timing?: SessionHistoryReadTiming;
};
type AdmittedSessionHistoryDelta = SessionHistoryDelta & { assertCurrent: () => void };
const queuedHistoryReads = new Map<string, QueuedHistoryRead>();
let pendingHistoryReaders = 0;
let pendingHistoryBytes = 0;

function receivePage(
  queued: QueuedHistoryRead,
  signal?: AbortSignal,
  observation?: ReturnType<typeof observeSessionHistoryRead>,
): Promise<ForegroundHistoryResult> {
  queued.remainingReaders++;
  return queued.promise.then(
    (page) => {
      observation?.finish("ok", queued.timing, observation === queued.observer);
      queued.remainingReaders--;
      signal?.throwIfAborted();
      if (queued.remainingReaders === 0) {
        return page;
      }
      if (page.kind === "rpc" && page.page.encodedResponse) {
        const response = page.page.encodedResponse;
        const { encodedMessagesDeflate, ...metadata } = page.page;
        const copy = structuredClone({
          ...page,
          page: {
            ...metadata,
            encodedResponse: { ...response, messages: undefined, activity: undefined },
          },
        });
        return {
          ...copy,
          page: {
            ...copy.page,
            encodedMessagesDeflate,
            encodedResponse: {
              ...copy.page.encodedResponse,
              messages: response.messages,
              activity: response.activity,
            },
          },
        };
      }
      return structuredClone(page);
    },
    (error: unknown) => {
      observation?.finish("error", queued.timing, observation === queued.observer);
      queued.remainingReaders--;
      if (error instanceof SessionHistoryDeltaPreparationError) {
        signal?.throwIfAborted();
        if (queued.remainingReaders > 0) {
          throw new SessionHistoryDeltaPreparationError(structuredClone(error.partial));
        }
      }
      throw error;
    },
  );
}

function readQueuedHistory(
  input: SessionTranscriptHistoryWorkerInput | SessionColdMetadataWorkerInput,
  key: string,
  owner: SessionHistoryWorkerDatabase,
  signal?: AbortSignal,
): Promise<ForegroundHistoryResult> {
  signal?.throwIfAborted();
  const observation =
    input.kind === "history-page" ? observeSessionHistoryRead(input.request.kind) : undefined;
  const existing = queuedHistoryReads.get(key);
  if (existing) {
    if (observation && !existing.observer?.postgresTrace) {
      existing.observer = observation;
    }
    return receivePage(existing, signal, observation);
  }
  const pending = createDeferredCore<ForegroundHistoryResult>();
  const queued: QueuedHistoryRead = {
    promise: pending.promise,
    remainingReaders: 0,
    observer: observation,
  };
  queuedHistoryReads.set(key, queued);
  const forget = () => {
    if (queuedHistoryReads.get(key) === queued) {
      queuedHistoryReads.delete(key);
    }
  };
  const affinityKey =
    input.kind === "history-page" &&
    (input.request.kind === "rpc" ||
      input.request.kind === "rpc-message" ||
      input.request.kind === "http")
      ? JSON.stringify([
          input.target.transcript.storePath,
          input.target.transcript.agentId,
          input.target.transcript.sessionId,
        ])
      : undefined;
  const operation =
    input.kind === "cold-metadata"
      ? owner.readColdMetadata({ sessionId: input.sessionId, env: input.env })
      : owner.run(
          () => {
            forget();
            return queued.observer
              ? { ...input, timed: true, postgresTrace: queued.observer.postgresTrace }
              : input;
          },
          key.length * 2,
          (timing) => {
            queued.timing = timing;
          },
          affinityKey,
        );
  void operation.then(
    (result) => {
      forget();
      pending.resolve(result);
    },
    (error: unknown) => {
      forget();
      pending.reject(error);
    },
  );
  return receivePage(queued, signal, observation);
}

function captureHistoryRequest(request: SessionHistoryWorkerRequest): SessionHistoryWorkerRequest {
  if (request.kind !== "rpc" && request.kind !== "rpc-message" && request.kind !== "http") {
    const target = request.params.target;
    const capturedTarget = {
      ...target,
      sessionEntry: target.sessionEntry ? { sessionId: target.sessionEntry.sessionId } : undefined,
      ...(target.env ? { env: captureSessionTranscriptStorageEnvironment(target.env) } : {}),
    };
    const captured = { ...request };
    captured.params = {
      ...structuredClone({ ...request.params, target: undefined }),
      target: capturedTarget,
    };
    if (captured.kind === "recent-page") {
      if (captured.params.exactArchivePath) {
        captured.params.exactArchivePath = path.resolve(captured.params.exactArchivePath);
      } else {
        delete captured.params.exactArchivePath;
      }
    }
    return captured;
  }
  const entry = request.kind === "http" ? request.params.target.sessionEntry : request.params.entry;
  const cliBinding = getCliSessionBinding(entry, "claude-cli");
  const capturedEntry = entry
    ? {
        sessionId: entry.sessionId,
        updatedAt: entry.updatedAt,
        sessionStartedAt: entry.sessionStartedAt,
        ...(cliBinding ? { cliSessionBindings: { "claude-cli": cliBinding } } : {}),
      }
    : undefined;
  if (request.kind === "rpc" || request.kind === "rpc-message") {
    const captured = { ...request };
    captured.params = {
      ...structuredClone({ ...request.params, entry: undefined }),
      entry: capturedEntry,
    };
    return captured;
  }
  const params = request.params;
  return {
    kind: "http",
    params: {
      target: {
        agentId: params.target.agentId,
        sessionEntry: capturedEntry,
        sessionId: params.target.sessionId,
        sessionKey: params.target.sessionKey,
        storePath: params.target.storePath,
        ...(params.target.env
          ? { env: captureSessionTranscriptStorageEnvironment(params.target.env) }
          : {}),
      },
      maxChars: params.maxChars,
      limit: params.limit,
      cursor: params.cursor,
    },
  };
}

type SessionHistoryPageValue<Result> = Result extends { result: infer Value }
  ? Value
  : Result extends { binding: infer Value }
    ? Value
    : Result extends { page: infer Value }
      ? Value
      : Result extends { snapshot: infer Value }
        ? Value
        : Result extends { count: infer Value }
          ? Value
          : Result extends { messages: infer Value }
            ? Value
            : Result extends { kind: "delta" }
              ? AdmittedSessionHistoryDelta
              : Result extends { kind: "inline-visibility" }
                ? { subagentCoordination: SessionHistorySubagentFacts; assertCurrent: () => void }
                : never;

type SessionHistoryPageValues = {
  [Result in SessionHistoryWorkerResult as Result["kind"]]: SessionHistoryPageValue<Result>;
};

export function readSessionHistoryPageInWorker<Request extends SessionHistoryWorkerRequest>(
  request: Request,
  signal?: AbortSignal,
): Promise<SessionHistoryPageValues[Request["kind"]]>;
export async function readSessionHistoryPageInWorker(
  request: SessionHistoryWorkerRequest,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const capturedRequest = captureHistoryRequest(request);
  const scope: SessionTranscriptReadScope =
    capturedRequest.kind === "rpc" || capturedRequest.kind === "rpc-message"
      ? {
          agentId: capturedRequest.params.sessionAgentId,
          sessionId: capturedRequest.params.sessionId,
          sessionEntry: capturedRequest.params.entry,
          sessionKey: capturedRequest.params.canonicalKey,
          storePath: capturedRequest.params.storePath,
        }
      : capturedRequest.params.target;
  const env = captureSessionTranscriptStorageEnvironment(scope.env ?? process.env);
  const bound = prepareSessionTranscriptReadTargetCore(scope);
  const capturedScope = {
    ...scope,
    agentId: bound.agentId,
    storePath: path.resolve(bound.storePath),
    env,
  };
  const stateContext = captureOpenClawStateWorkerContext({ env });
  const cfg = getRuntimeConfig();
  const receipt = resolveSessionTranscriptReadFence({
    agentId: normalizeAgentId(bound.agentId),
    sessionId: scope.sessionId,
  });
  const admission = receipt ? { ...receipt } : undefined;
  let inputBytes = JSON.stringify(capturedRequest).length * 2;
  if (
    pendingHistoryReaders >= DEFAULT_WORKER_PENDING_TASKS ||
    pendingHistoryBytes + inputBytes > DEFAULT_WORKER_PENDING_BYTES
  ) {
    throw new WorkerTaskError("worker task capacity reached", "overloaded");
  }
  pendingHistoryReaders++;
  pendingHistoryBytes += inputBytes;
  try {
    const resolved = await prepareSqliteTranscriptReadScope(capturedScope, signal);
    signal?.throwIfAborted();
    const entryValidationKey = bound.entryValidationScope
      ? resolveSqliteScope({
          agentId: resolved.agentId,
          sessionKey: bound.entryValidationScope.sessionKey,
        }).sessionKey
      : undefined;
    const sessionKey = entryValidationKey ?? bound.sessionKey;
    const normalizedSessionKey = entryValidationKey ?? resolved.sessionKey;
    const databaseOptions = toDatabaseOptions(resolved);
    const currentSource = {
      agentId: databaseOptions.agentId,
      path: resolveOpenClawAgentSqlitePath(databaseOptions),
    };
    const accountingTarget =
      capturedRequest.kind === "active-accounting" && !admission && normalizedSessionKey
        ? {
            path: currentSource.path,
            sessionKey: normalizedSessionKey,
            sessionId: resolved.sessionId,
          }
        : undefined;
    if (capturedRequest.kind === "active-accounting" && accountingTarget) {
      const accounting = readSessionTranscriptAccountingFromReplica(
        accountingTarget,
        capturedRequest.params.options,
      );
      if (accounting && !capturedRequest.params.options.includeContextBoundary) {
        return accounting;
      }
    }
    const preparedTarget = resolved;
    const artifactSummaryScope =
      capturedRequest.kind === "artifacts" &&
      !admission &&
      isCacheableArtifactSummaryListQuery(capturedRequest.params.query)
        ? {
            databasePath: currentSource.path,
            agentId: preparedTarget.agentId,
            sessionId: preparedTarget.sessionId,
            query: capturedRequest.params.query,
          }
        : undefined;
    let preparedArtifactSeed: ReturnType<typeof prepareArtifactSummaryWorkerSeed> | undefined;
    if (artifactSummaryScope && capturedRequest.kind === "artifacts") {
      preparedArtifactSeed = prepareArtifactSummaryWorkerSeed(
        artifactSummaryScope,
        artifactSummaryScope.query,
      );
      capturedRequest.params.query = preparedArtifactSeed.workerQuery;
      if (preparedArtifactSeed.seed) {
        capturedRequest.params.summarySeed = preparedArtifactSeed.seed;
      }
      if (preparedArtifactSeed.derivedFromFiles) {
        capturedRequest.params.assistantFallback = true;
      }
    } else if (
      capturedRequest.kind === "artifacts" &&
      !admission &&
      (capturedRequest.params.query.kind === "download-grant" ||
        capturedRequest.params.query.kind === "download-response") &&
      !capturedRequest.params.query.hint
    ) {
      capturedRequest.params.query.hint = lookupCachedArtifactDownloadHint(
        {
          databasePath: currentSource.path,
          agentId: preparedTarget.agentId,
          sessionId: preparedTarget.sessionId,
        },
        capturedRequest.params.query,
      );
    }
    const acquired = await withSessionHistoryWorkerDatabase(databaseOptions, async (owner) => {
      const sourceReads =
        capturedRequest.kind === "rpc" ||
        capturedRequest.kind === "rpc-message" ||
        capturedRequest.kind === "http" ||
        capturedRequest.kind === "delta" ||
        capturedRequest.kind === "inline-visibility"
          ? await prepareGatewaySessionStoreReadSourcesAsync({
              cfg,
              currentSource,
              env,
              registryPath: stateContext.admission.databasePath,
            })
          : undefined;
      const target: Omit<PreparedSessionHistoryReadTarget, "database"> = {
        transcript: {
          agentId: preparedTarget.agentId,
          sessionId: preparedTarget.sessionId,
          ...(normalizedSessionKey ? { sessionKey: normalizedSessionKey } : {}),
          storePath: capturedScope.storePath,
          sessionFile: sessionKey ?? preparedTarget.sessionId,
        },
        stateDatabase: {
          path: stateContext.admission.databasePath,
          environment: stateContext.environment,
        },
        ...(sourceReads?.request
          ? { sourceDiscovery: sourceReads.request }
          : { sourceDatabases: {} }),
        ...(entryValidationKey ? { entryValidationKey } : {}),
      };
      const input: SessionTranscriptHistoryWorkerInput = {
        kind: "history-page",
        database: currentSource,
        request: capturedRequest,
        target,
        ...(admission ? { admission } : {}),
      };
      const key = JSON.stringify(input);
      const metadataInput: SessionColdMetadataWorkerInput = {
        kind: "cold-metadata",
        database: currentSource,
        sessionId: preparedTarget.sessionId,
        env,
      };
      const metadataKey = JSON.stringify(metadataInput);
      const additionalBytes = (key.length + metadataKey.length) * 2 - inputBytes;
      if (pendingHistoryBytes + additionalBytes > DEFAULT_WORKER_PENDING_BYTES) {
        throw new WorkerTaskError("worker task capacity reached", "overloaded");
      }
      pendingHistoryBytes += additionalBytes;
      inputBytes += additionalBytes;
      const assertCurrent = () => {
        signal?.throwIfAborted();
        stateContext.maintenanceScope?.assertAdmission();
        stateContext.admission.assertCurrent();
        owner.assertCurrent();
      };
      let result: SessionHistoryWorkerResult;
      const exactArchiveRead =
        capturedRequest.kind === "recent-page" &&
        capturedRequest.params.exactArchivePath !== undefined;
      const readOnly =
        capturedRequest.kind === "recent-usage" ||
        capturedRequest.kind === "history-event-page" ||
        capturedRequest.kind === "active-accounting" ||
        capturedRequest.kind === "bounded-tail" ||
        capturedRequest.kind === "recent-text"
          ? true
          : capturedRequest.kind === "artifacts"
            ? capturedRequest.params.query.kind === "image-page"
            : exactArchiveRead
              ? true
              : capturedRequest.kind === "message-page" ||
                  capturedRequest.kind === "around-id" ||
                  capturedRequest.kind === "source-messages" ||
                  capturedRequest.kind === "recent-page"
                ? capturedRequest.params.options.readOnly
                : false;
      let retriedProjection = false;
      const readPage = () => readQueuedHistory(input, key, owner, signal);
      try {
        if (exactArchiveRead) {
          const page = await readPage();
          if (page.kind === "cold-metadata") {
            throw new Error("Session history worker returned cold metadata instead of history");
          }
          result = page;
        } else {
          result = await readRestoredSessionTranscript(
            capturedScope,
            async () => {
              let page: ForegroundHistoryResult;
              try {
                page = await readPage();
              } catch (error) {
                if (
                  (capturedRequest.kind === "active-accounting" ||
                    capturedRequest.kind === "recent-text" ||
                    (capturedRequest.kind === "bounded-tail" &&
                      !capturedRequest.params.options.readOnly)) &&
                  isSessionTranscriptProjectionUnavailableError(error)
                ) {
                  startSessionTranscriptIndexReconcile({
                    ...databaseOptions,
                    preferredSessionId: preparedTarget.sessionId,
                  });
                }
                if (
                  readOnly ||
                  retriedProjection ||
                  !isSessionTranscriptProjectionUnavailableError(error) ||
                  error.reason !== "rebuilding"
                ) {
                  throw error;
                }
                retriedProjection = true;
                startSessionTranscriptIndexReconcile({
                  ...databaseOptions,
                  preferredSessionId: preparedTarget.sessionId,
                });
                const deadline = new AbortController();
                const timer = setTimeout(() => deadline.abort(error), 3_000);
                timer.unref();
                try {
                  await waitForSessionTranscriptProjection(
                    capturedScope,
                    signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
                  );
                } catch (waitError) {
                  if (
                    waitError === error ||
                    (waitError instanceof Error &&
                      waitError.name === "AbortError" &&
                      waitError.cause === error)
                  ) {
                    throw error;
                  }
                  throw waitError;
                } finally {
                  clearTimeout(timer);
                }
                page = await readPage();
              }
              if (page.kind === "cold-metadata") {
                throw new Error("Session history worker returned cold metadata instead of history");
              }
              return page;
            },
            {
              readOnly,
              assertCurrent,
              coldRead: {
                target: preparedTarget,
                readMetadata: async (phase) => {
                  const metadata =
                    phase === "initial"
                      ? await readQueuedHistory(metadataInput, metadataKey, owner, signal)
                      : await owner.readColdMetadata({
                          sessionId: metadataInput.sessionId,
                          env,
                        });
                  if (metadata.kind !== "cold-metadata") {
                    throw new Error(
                      "Session history worker returned history instead of cold metadata",
                    );
                  }
                  return metadata;
                },
              },
            },
          );
        }
      } catch (error) {
        if (
          error instanceof SessionHistoryDeltaPreparationError &&
          capturedRequest.kind === "delta"
        ) {
          result = { kind: "delta", ...error.partial };
        } else {
          throw error;
        }
      }
      return {
        result,
        assertCurrent,
      };
    });
    const { assertCurrent, result } = acquired;
    assertCurrent();
    if (result.kind !== capturedRequest.kind) {
      throw new Error("Session history worker returned the wrong page type");
    }
    if (result.kind === "transcript-binding") {
      return result.binding;
    }
    if (
      result.kind === "artifacts" &&
      result.summarySync &&
      result.result.kind === "list" &&
      artifactSummaryScope
    ) {
      return applyArtifactSummaryWorkerSync(
        artifactSummaryScope,
        artifactSummaryScope.query,
        result.result,
        result.summarySync,
        preparedArtifactSeed,
      );
    }
    if (accountingTarget && result.kind === "active-accounting" && result.seed) {
      retainSessionActorAccounting(accountingTarget, result.seed);
    }
    if ("result" in result) {
      return result.result;
    }
    if (result.kind === "delta") {
      const delta: AdmittedSessionHistoryDelta = { ...result, assertCurrent };
      return delta;
    }
    if (result.kind === "inline-visibility") {
      return { subagentCoordination: result.subagentCoordination, assertCurrent };
    }
    return result.kind === "rpc"
      ? result.page
      : result.kind === "http"
        ? result.snapshot
        : result.kind === "message-count"
          ? result.count
          : result.messages;
  } finally {
    pendingHistoryReaders--;
    pendingHistoryBytes -= inputBytes;
  }
}
