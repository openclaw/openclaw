import "../../test-utils/prepare-compiled-subprocesses.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import { createStopProviderWitness } from "../../../scripts/lib/gateway-bench-stop.ts";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { waitForSessionMaintenance } from "../../agents/session-maintenance/coordinator.js";
import {
  prepareSessionMaintenanceRequest,
  scheduleSessionMaintenance,
} from "../../agents/session-maintenance/run.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import * as entryOwner from "../../config/sessions/session-accessor.sqlite-entry.js";
import * as maintenanceReads from "../../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import * as cancellationHandoff from "../../config/sessions/terminal-cancellation-handoff.js";
import * as agentEventOwner from "../../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  getAgentRunContextOwnership,
  registerAgentRunContext,
} from "../../infra/agent-run-registry.js";
import * as registry from "../../infra/agent-run-registry.js";
import { resetDatabaseEngineSelectionForTest } from "../../infra/database-engine/context.test-support.js";
import { dropPostgresTestSchemas } from "../../infra/postgres-sync/schema-cleanup.test-support.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type { SqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import * as workerStore from "../../infra/sqlite-worker-store.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import * as drainAdmission from "../../process/gateway-work-admission.js";
import * as deletionAdmission from "../../sessions/session-agent-work-admission.js";
import * as stopNotification from "../../sessions/session-run-stopped.js";
import * as cancellationPublisher from "../../sessions/terminal-cancellation-save.js";
import * as detachedOwner from "../../shared/detached-async-context.js";
import * as queueOwner from "../../shared/store-writer-queue.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { isAgentDatabaseClosing } from "../../state/openclaw-agent-db-resources.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import * as agentExecution from "../../state/openclaw-agent-execution.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";
import { agentDatabaseWriteAdmissionState } from "../../state/openclaw-agent-write-admission-state.js";
import * as agentWriteOwner from "../../state/openclaw-agent-write-admission.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import { captureEnv } from "../../test-utils/env.js";
import * as retentionOwner from "../../trajectory/runtime-retention.js";
import { createSqliteTrajectoryRuntimeSink } from "../../trajectory/runtime-store-writer.js";
import { createTrajectoryEvent } from "../../trajectory/runtime-store.test-support.js";
import { closeProvider, listenProvider } from "../gateway-provider-fixture.test-support.js";
import * as lifecycleStateOwner from "../session-lifecycle-state.js";
import * as restartSelectionOwner from "../session-restart-resume-selection.js";
import * as restartMarkerOwner from "../session-restart-resume.js";
import * as sessionReadOwner from "../session-utils-store-worker.js";
import { startGatewayWithClient, disconnectGatewayClient } from "../test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "../test-openai-responses-model.js";
import * as stopSnapshot from "./chat-aborted-partial.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connectionString = typeof configured === "string" ? configured : undefined;

it
  .skipIf(!connectionString)
  .for([
    "provider-and-append-attribution",
    "receipt-missing",
    "receipt-deferred",
    "provider-cleanup",
    "initial-read-missing",
    "initial-read-other-incarnation",
    "initial-read-legacy-revision",
    "initial-read-projection-off",
    "initial-read-selected-error",
    "initial-read-primary-error",
    "initial-source-current",
    "initial-source-alternate",
    "initial-source-missing",
    "initial-source-identity",
    "initial-source-birthtime",
    "initial-source-path",
    "initial-source-agent",
    "initial-read-projection-off-matching",
    "selection-current",
    "selection-other-target",
    "selection-ambiguous",
    "selection-missing",
    "selection-shared",
    "selection-writer",
    "selection-revision",
    "scoped-aborted",
    "scoped-no-result",
    "scoped-release-error",
    "fallback-current",
    "fallback-read-once",
    "receipt-replay-current",
    "receipt-replay-settled",
    "receipt-replay-incomplete",
    "receipt-replay-foreign-run",
    "receipt-replay-settled-lease-loss",
    "receipt-replay-settled-source-change",
    "receipt-replay-new-claim",
    "receipt-replay-guard-error",
    "receipt-restart-drain",
    "selection-foreign-source",
    "fallback-activity",
    "fallback-queue",
    "fallback-unconfirmed",
    "fallback-owner-activity",
    "fallback-owner-queue",
    "disjoint",
    "disjoint-loaded",
    "queued-label",
    "queued-maintenance",
    "two-held",
    "trajectory",
    "trajectory-nested",
    "trajectory-same-session",
    "trajectory-maintenance",
    "same-session",
    "maintenance",
    "rollback",
    "preview-decode",
    "preview-cache",
    "stale-run",
    "stale-source",
    "unconfirmed",
    "stale-generation",
    "close",
    "drain",
  ] as const)(
  "settles an exact RPC cancellation on its owned PostgreSQL generation: %s",
  { timeout: 120_000 },
  async (mode, { signal, annotate }) => {
    const withBackgroundWrites =
      mode === "disjoint-loaded" || mode === "queued-label" || mode === "queued-maintenance";
    const disjoint = mode === "disjoint" || withBackgroundWrites || mode === "two-held";
    const trajectoryMode =
      mode === "trajectory" ||
      mode === "trajectory-nested" ||
      mode === "trajectory-same-session" ||
      mode === "trajectory-maintenance";
    const missingReceipt = mode === "receipt-missing";
    const deferredReceipt = mode === "receipt-deferred" || mode.startsWith("receipt-replay-");
    const selectionMode =
      mode.startsWith("selection-") || deferredReceipt || mode === "receipt-restart-drain";
    let deletionOwner: deletionAdmission.SessionWorkAdmissionClosure | undefined;
    type RetainedEvent = {
      event: Parameters<typeof lifecycleStateOwner.prepareGatewaySessionLifecycleEvent>[0]["event"];
      exact: boolean;
    };
    const retainedEventScope = new AsyncLocalStorage<RetainedEvent>();
    const retainedEvents: Array<
      RetainedEvent & {
        write: Parameters<typeof deletionAdmission.retainAgentDeletionTerminalWrite>[1];
      }
    > = [];
    const selectionRefusal = mode === "selection-writer" || mode === "selection-revision";
    const fallbackMode = mode.startsWith("fallback-");
    const fallbackOwnerMode = mode === "fallback-owner-activity" || mode === "fallback-owner-queue";
    const unconfirmed =
      mode === "unconfirmed" || mode === "fallback-unconfirmed" || mode === "scoped-release-error";
    await using cleanup = new AsyncDisposableStack();
    const prefix = "terminal_" + randomUUID().replaceAll("-", "").slice(0, 12);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "oc-stop-"));
    cleanup.defer(() => fs.rm(root, { force: true, recursive: true }));
    const env = {
      HOME: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
      OPENCLAW_CANCEL_TEST_DSN: connectionString!,
    };
    const old = captureEnv(Object.keys(env));
    cleanup.defer(() => old.restore());
    Object.assign(process.env, env);
    cleanup.defer(() => resetDatabaseEngineSelectionForTest());
    const control = new Client({ connectionString });
    await control.connect();
    cleanup.defer(async () => {
      try {
        await dropPostgresTestSchemas(control, prefix);
      } finally {
        await control.end();
      }
    });
    const observe = async <T>(read: (client: Client) => Promise<T>) => {
      const c = new Client({ connectionString });
      await c.connect();
      try {
        return await read(c);
      } finally {
        await c.end();
      }
    };
    const runId = randomUUID();
    const stream = createStopProviderWitness(runId);
    const provider = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        req.resume();
        res.writeHead(404).end();
        return;
      }
      void stream.receive(req, res);
    });
    const model = buildMockOpenAiResponsesProvider(await listenProvider(provider));
    cleanup.defer(() => closeProvider(provider));
    const target = "agent:main:terminal-save",
      other = "agent:main:other",
      abort = createDeferred(),
      entered = createDeferred(),
      committed: string[] = [],
      events: string[] = [];
    const committedEvents: Array<{
      phase: string;
      cancellation: boolean;
      operationId: number;
      status: string | undefined;
      run: string | undefined;
      event: {
        ts: number;
        startedAt: unknown;
        endedAt: unknown;
        stopReason: unknown;
        status: unknown;
        aborted: unknown;
        executionStarted: unknown;
      };
      post: {
        sessionId: string;
        updatedAt: number;
        startedAt: number | undefined;
        endedAt: number | undefined;
        runtimeMs: number | undefined;
        lastActivityAt: number | undefined;
        lastRunErrorPresent: boolean;
      };
      failedRunEffect: boolean;
    }> = [];
    let fallbackOwnerCurrent = true;
    let fallbackOwnerRefusals = 0;
    let fallbackActivityReads = 0;
    let secondPreviewRead: boolean | undefined;
    let fallbackSourceChecks = 0;
    let fallbackQueueTask: object | undefined;
    const fallbackRead = createDeferred();
    const patchAbort = new AbortController();
    const patchAbortError = new Error("test: explicit patch cancellation");
    const releaseFailure = new Error("test: scoped executor release failed");
    let releaseFailures = 0;
    let patchFailure: unknown;
    let noResult: unknown = "not settled";
    let noResultTiming: { startedAt: number; endedAt: number; runtimeMs: number } | undefined;
    let armPreviewFailure: (() => Promise<void>) | undefined;
    let previewFaultArmed = false;
    const shutdownScope = new AsyncLocalStorage<boolean>();
    const shutdownStages: Array<{
      phase: string;
      at: number;
      selected?: Array<{
        matchesRun: boolean;
        needsResume: boolean;
        operationAborted: boolean | undefined;
      }>;
    }> = [];
    let inspectClose: () => unknown = () => ({ phase: "setup" });
    const terminalScope = new AsyncLocalStorage<boolean>();
    const selectionScope = new AsyncLocalStorage<boolean>();
    const selectionRead = createDeferred();
    let selectionReads = 0;
    let selectionPublications = 0;
    let selectionObserved:
      | { sessionId: string; writer: string | undefined; revision: string | undefined }
      | undefined;
    const nestedTrajectoryScope = new AsyncLocalStorage<boolean>();
    const trajectoryWriteScope = new AsyncLocalStorage<boolean>();
    const fifoScope = new AsyncLocalStorage<"trajectory" | "terminal">();
    const fifoTasks: { trajectory?: object; terminal?: object } = {};
    const commitOrder: string[] = [];
    const fifoMode = mode === "trajectory-same-session" || mode === "trajectory-maintenance";
    const nestedQueueAbort = new AbortController();
    let nestedQueueWitness: { keys: readonly string[]; holder: string | undefined } | undefined;
    using probes = new DisposableStack();
    const persistRestart = restartMarkerOwner.persistRunningSessionsForRestart;
    cleanup.use(
      vi
        .spyOn(restartMarkerOwner, "persistRunningSessionsForRestart")
        .mockImplementation((params) => {
          shutdownStages.push({ phase: "persistence-start", at: performance.now() });
          params.signal?.addEventListener(
            "abort",
            () => {
              shutdownStages.push({ phase: "persistence-aborted", at: performance.now() });
            },
            { once: true },
          );
          const task = shutdownScope.run(true, () => persistRestart(params));
          void task.then(
            () => {
              shutdownStages.push({ phase: "persistence-settled", at: performance.now() });
            },
            () => {
              shutdownStages.push({ phase: "persistence-rejected", at: performance.now() });
            },
          );
          return task;
        }),
    );
    const selectRestart = restartSelectionOwner.selectLiveRestartResumeSessions;
    cleanup.use(
      vi
        .spyOn(restartSelectionOwner, "selectLiveRestartResumeSessions")
        .mockImplementation((...args) => {
          const observed = shutdownScope.getStore() === true;
          if (observed) {
            shutdownStages.push({ phase: "selection-start", at: performance.now() });
          }
          const task = selectRestart(...args);
          if (observed) {
            void task.then(
              (selected) => {
                shutdownStages.push({
                  phase: "selection-settled",
                  at: performance.now(),
                  selected: [...selected.values()].map((entry) => ({
                    matchesRun: entry.sourceRunId === runId,
                    needsResume: entry.needsResume,
                    operationAborted: entry.interruptedOperation?.abortSignal.aborted,
                  })),
                });
              },
              () => {
                shutdownStages.push({ phase: "selection-rejected", at: performance.now() });
              },
            );
          }
          return task;
        }),
    );
    const prepareLifecycle = lifecycleStateOwner.prepareGatewaySessionLifecycleEvent;
    probes.use(
      vi
        .spyOn(lifecycleStateOwner, "prepareGatewaySessionLifecycleEvent")
        .mockImplementation((params) => {
          const exact = cancellationPublisher.isCapturedRpcCancellationEvent(params.event);
          if (exact && mode === "receipt-restart-drain" && params.event.runId === runId) {
            const draining = vi
              .spyOn(drainAdmission, "getGatewayRestartDrainSignal")
              .mockReturnValue(AbortSignal.abort());
            try {
              return prepareLifecycle(params);
            } finally {
              draining.mockRestore();
            }
          }
          const persist = prepareLifecycle(params);
          if (exact && mode === "provider-cleanup" && params.event.runId === runId) {
            return async () => {
              await withinTest(selectedStream.closed, signal);
              clearAgentRunContext(runId, params.event.lifecycleGeneration);
              return persist();
            };
          }
          return deferredReceipt && params.event.runId === runId
            ? () => retainedEventScope.run({ event: params.event, exact }, persist)
            : persist;
        }),
    );
    const retainTerminalWrite = deletionAdmission.retainAgentDeletionTerminalWrite;
    probes.use(
      vi
        .spyOn(deletionAdmission, "retainAgentDeletionTerminalWrite")
        .mockImplementation((...args) => {
          const retained = retainTerminalWrite(...args);
          const observed = retainedEventScope.getStore();
          if (deferredReceipt && retained && observed) {
            retainedEvents.push({ ...observed, write: args[1] });
          }
          return retained;
        }),
    );
    const droppedCancellationEvents = new Set<object>();
    const missingSaveObserved = createDeferred();
    let droppedCancellationCallbacks = 0;
    const subscribeRuntime = agentEventOwner.onAgentRuntimeEvent;
    probes.use(
      vi
        .spyOn(agentEventOwner, "onAgentRuntimeEvent")
        .mockImplementation((listener, captureDelivery) =>
          subscribeRuntime((event, isDeliveryCurrent) => {
            if (
              missingReceipt &&
              event.runId === runId &&
              cancellationPublisher.isCapturedRpcCancellationEvent(event)
            ) {
              droppedCancellationEvents.add(event);
              droppedCancellationCallbacks++;
              missingSaveObserved.resolve();
              return;
            }
            listener(event, isDeliveryCurrent);
          }, captureDelivery),
        ),
    );
    const selectedLookupError = mode === "initial-read-selected-error";
    const failedLookup = selectedLookupError || mode === "initial-read-primary-error";
    const matchingOptOut = mode === "initial-read-projection-off-matching";
    const physicalCase = mode.startsWith("initial-source-");
    const sameStore = mode === "initial-source-current" || mode === "initial-source-alternate";
    const alternateLookup = selectedLookupError || mode === "initial-source-alternate";
    type Source = NonNullable<
      Awaited<
        ReturnType<typeof sessionReadOwner.loadGatewaySessionEntryReadOnlyInWorker>
      >["capturedReadSource"]
    >;
    let initialSource: Source | undefined;
    let publicationSource: Source | undefined;
    const snapshotRead = new AsyncLocalStorage<boolean>();
    const lookupError = new Error("fixture: exact Stop snapshot unavailable");
    const publications: Array<{ revision?: string; reserved: boolean }> = [];
    let missingProjectionReads = 0;
    let lookupThrew = false;
    const capturePublication = cancellationPublisher.captureRpcCancellationPublication;
    probes.use(
      vi
        .spyOn(cancellationPublisher, "captureRpcCancellationPublication")
        .mockImplementation((...args) => {
          if (physicalCase && args[1] === runId) {
            publicationSource = args[3];
          }
          const publish = capturePublication(...args);
          if ((failedLookup || matchingOptOut) && args[1] === runId) {
            publications.push({ revision: args[2], reserved: Boolean(publish) });
          }
          if (!selectionMode || args[1] !== runId || !publish) {
            return publish;
          }
          return (emit) =>
            publish(() => {
              selectionPublications++;
              return selectionScope.run(true, emit);
            });
        }),
    );
    const loadEntry = sessionReadOwner.loadGatewaySessionEntryReadOnlyInWorker;
    probes.use(
      vi
        .spyOn(sessionReadOwner, "loadGatewaySessionEntryReadOnlyInWorker")
        .mockImplementation(async (...args) => {
          const observeSelection =
            selectionMode && selectionScope.getStore() === true && args[0].key === target;
          if (failedLookup && snapshotRead.getStore() && args[0].key === target) {
            lookupThrew = true;
            throw lookupError;
          }
          let loaded = await loadEntry(...args);
          // After the failed snapshot, ordinary projection can legitimately find no row.
          // Hide it only from this synthetic read, not the independent SQL witness.
          if (failedLookup && lookupThrew && args[0].key === target && !snapshotRead.getStore()) {
            missingProjectionReads++;
            return { ...loaded, entry: undefined };
          }
          if (!observeSelection || selectionReads > 0) {
            return loaded;
          }
          expect(loaded.entry?.lifecycleRunId).toBe(runId);
          expect(loaded.entry?.activeWriterRunId).toBe(runId);
          selectionReads++;
          if (selectionRefusal || mode === "selection-shared") {
            await entryOwner.patchSessionEntryCore(
              { agentId: "main", sessionKey: target, storePath: loaded.storePath },
              () =>
                mode === "selection-writer"
                  ? {
                      lifecycleRunId: "selection-successor",
                      activeWriterRunId: "selection-successor",
                    }
                  : mode === "selection-revision"
                    ? { lifecycleRevision: "selection-successor-revision" }
                    : {
                        publicShare: {
                          id: "synthetic-initial-share",
                          sessionId: loaded.entry!.sessionId,
                          createdAt: 1,
                        },
                      },
            );
            loaded = await loadEntry(...args);
          }
          if (!loaded.entry) {
            throw new Error("Initial cancellation selection lost its test row");
          }
          selectionObserved = {
            sessionId: loaded.entry.sessionId,
            writer: loaded.entry.activeWriterRunId,
            revision: loaded.entry.lifecycleRevision,
          };
          await annotate(
            JSON.stringify({ mode, phase: "initial-cancellation-selected", ...selectionObserved }),
          );
          if (deferredReceipt) {
            const operationId = randomUUID();
            const deletionTarget = { agentId: "main" };
            deletionAdmission.publishAgentDeletionWorkAdmission(deletionTarget, operationId, true);
            cleanup.defer(() =>
              deletionAdmission.publishAgentDeletionWorkAdmission(
                deletionTarget,
                operationId,
                false,
              ),
            );
            deletionOwner = [...deletionAdmission.sessionWorkAdmissionClosures].find(
              (owner) => owner.deletionOperationId === operationId,
            );
            expect(deletionOwner).toBeDefined();
          }
          selectionRead.resolve();
          if (mode === "selection-other-target") {
            const foreign = await loadEntry({ ...args[0], key: other });
            // Model a stale router that returns a different target after controller selection.
            return foreign;
          }
          if (mode === "selection-foreign-source" && loaded.capturedReadSource) {
            return {
              ...loaded,
              capturedReadSource: {
                ...loaded.capturedReadSource,
                path: loaded.capturedReadSource.path + ".wrong",
              },
            };
          }
          if (mode === "selection-ambiguous") {
            return { ...loaded, storeKeys: [...loaded.storeKeys, other] };
          }
          return mode === "selection-missing" ? { ...loaded, entry: undefined } : loaded;
        }),
    );
    const queueTasks = new WeakMap<object, { label: string; callers: string[] }>();
    const runQueue = queueOwner.runQueuedStoreWrite;
    probes.use(
      vi
        .spyOn(queueOwner, "runQueuedStoreWrite")
        .mockImplementation(<T>(params: Parameters<typeof runQueue<T>>[0]) => {
          const before = new Set(params.queues.get(params.storePath)?.pending);
          const stackLimit = Error.stackTraceLimit;
          let callers: string[];
          try {
            Error.stackTraceLimit = 64;
            callers = (new Error().stack ?? "")
              .split("\n")
              .filter((line) => line.includes("/src/"))
              .slice(0, 40);
          } finally {
            Error.stackTraceLimit = stackLimit;
          }
          const result = runQueue<T>(params);
          for (const task of params.queues.get(params.storePath)?.pending ?? []) {
            if (!before.has(task)) {
              queueTasks.set(task, { label: params.label, callers });
              if (
                (mode === "fallback-queue" || mode === "fallback-owner-queue") &&
                terminalScope.getStore() &&
                params.timing &&
                "operationLabel" in params.timing &&
                params.timing.operationLabel === "session-entry-target.patch"
              ) {
                fallbackQueueTask = task;
              }
              const fifo = fifoScope.getStore();
              if (fifoMode && fifo && params.resource) {
                expect(fifoTasks[fifo]).toBeUndefined();
                fifoTasks[fifo] = task;
              }
              if (nestedTrajectoryScope.getStore() && params.resource) {
                nestedQueueWitness = {
                  keys: params.keys ?? [],
                  holder: agentDatabaseWriteAdmissionState.queues.get(params.storePath)?.holder
                    ?.operation,
                };
                nestedQueueAbort.abort(
                  new Error("Nested trajectory write self-enqueued behind its direct owner"),
                );
              }
            }
          }
          return result;
        }),
    );
    const scheduleRetention = vi.spyOn(retentionOwner, "scheduleSqliteTrajectoryRuntimeRetention");
    probes.use(scheduleRetention);
    const admitWrite = agentWriteOwner.runOpenClawAgentWorkerWrite;
    probes.use(
      vi
        .spyOn(agentWriteOwner, "runOpenClawAgentWorkerWrite")
        .mockImplementation(<T>(...args: Parameters<typeof admitWrite<T>>) => {
          if (trajectoryWriteScope.getStore() && args[7]?.kind === "trajectory-append") {
            const run = args[1];
            args[1] = async () => {
              const result = await run();
              if (fifoMode) {
                expect(observeTrajectoryCommit).toBeTypeOf("function");
                await observeTrajectoryCommit!();
                commitOrder.push("trajectory");
              }
              return result;
            };
            return fifoScope.run("trajectory", () => admitWrite<T>(...args));
          }
          if (terminalScope.getStore() && args[7]?.kind === "terminal-cancellation") {
            return fifoScope.run("terminal", () => admitWrite<T>(...args));
          }
          return admitWrite<T>(...args);
        }),
    );
    type Operation = Parameters<typeof cancellationHandoff.bindTerminalCancellationTarget>[0];
    const cancellationOperations = new Set<Operation>();
    const operationIds = new WeakMap<Operation, number>();
    const appliedCounts = new Map<number, number>();
    let nextOperationId = 1;
    const bindCancellation = cancellationHandoff.bindTerminalCancellationTarget;
    probes.use(
      vi
        .spyOn(cancellationHandoff, "bindTerminalCancellationTarget")
        .mockImplementation((op, owner) => {
          bindCancellation(
            op,
            fallbackMode && owner.runId === runId && owner.sessionKey === target
              ? {
                  ...owner,
                  assertCurrent() {
                    owner.assertCurrent();
                    if (!fallbackOwnerCurrent) {
                      fallbackOwnerRefusals++;
                      throw new Error("Captured cancellation owner expired before commit");
                    }
                  },
                  async readOriginalActivity() {
                    await annotate(JSON.stringify({ mode, phase: "fallback-activity-starting" }));
                    const activity = await owner.readOriginalActivity();
                    await annotate(JSON.stringify({ mode, phase: "fallback-activity-read" }));
                    fallbackActivityReads++;
                    if (mode === "fallback-read-once") {
                      await control.query(`CREATE SEQUENCE ${schema}.optional_read_probe;
                        CREATE FUNCTION ${schema}.observe_preview() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
                        PERFORM nextval('${name}.optional_read_probe'); RETURN NEW; END$$;
                        CREATE TRIGGER optional_read AFTER UPDATE OF row_transcript_json ON ${schema}.session_windows
                        FOR EACH ROW EXECUTE FUNCTION ${schema}.observe_preview()`);
                      fallbackRead.resolve();
                      return undefined;
                    }
                    if (mode === "fallback-activity") {
                      agentEventOwner.rotateAgentEventLifecycleGeneration();
                    }
                    if (mode === "fallback-owner-activity") {
                      fallbackOwnerCurrent = false;
                    }
                    if (mode === "fallback-queue" || mode === "fallback-owner-queue") {
                      expect(holdFallback).toBeTypeOf("function");
                      await holdFallback!();
                    }
                    fallbackRead.resolve();
                    return activity;
                  },
                }
              : owner,
          );
          if (owner.runId === runId && owner.sessionKey === target) {
            cancellationOperations.add(op);
          }
        }),
    );
    const captureExecution = agentExecution.captureOpenClawAgentDatabaseExecution;
    cleanup.use(
      vi
        .spyOn(agentExecution, "captureOpenClawAgentDatabaseExecution")
        .mockImplementation((...args) => {
          const execution = captureExecution(...args);
          if (mode === "scoped-release-error" && terminalScope.getStore()) {
            const releaseExecution = execution.release.bind(execution);
            cleanup.use(
              vi.spyOn(execution, "release").mockImplementation(async () => {
                await releaseExecution();
                releaseFailures++;
                throw releaseFailure;
              }),
            );
          }
          return execution;
        }),
    );
    const initial = entryOwner.applySessionEntryTargetOperation;
    using entryProbe = vi
      .spyOn(entryOwner, "applySessionEntryTargetOperation")
      .mockImplementation(async (scope, op, opts) => {
        if (
          op.kind !== "lifecycle" ||
          op.lifecycle.event.runId !== runId ||
          op.lifecycle.event.data?.aborted !== true
        ) {
          return initial(scope, op, opts);
        }
        const phase = String(op.lifecycle.event.data.phase);
        const operationId = operationIds.get(op) ?? nextOperationId++;
        operationIds.set(op, operationId);
        const cancellation = cancellationOperations.has(op);
        events.push(phase);
        if (phase === "end" && armPreviewFailure && !previewFaultArmed) {
          await armPreviewFailure();
          previewFaultArmed = true;
        }
        entered.resolve();
        const nextScope =
          mode === "stale-source" && phase === "end" && scope.readSource
            ? { ...scope, readSource: { ...scope.readSource, databaseBirthtime: "foreign" } }
            : scope;
        if (mode === "stale-generation" && phase === "end") {
          agentEventOwner.rotateAgentEventLifecycleGeneration();
        }
        if (mode === "stale-run" && phase === "end") {
          await entryOwner.patchSessionEntryCore(
            { agentId: "main", sessionKey: target, storePath: scope.storePath },
            () => ({ lifecycleRunId: "successor", activeWriterRunId: "successor" }),
          );
        }
        if (cancellation && mode === "scoped-aborted") {
          patchAbort.abort(patchAbortError);
        }
        return terminalScope
          .run(phase === "end", async () => {
            if (cancellation && mode === "scoped-no-result") {
              const { startedAt, endedAt } = op.lifecycle.event.data ?? {};
              if (typeof startedAt !== "number" || typeof endedAt !== "number") {
                throw new Error("No-result cancellation omitted its timing facts");
              }
              noResultTiming = { startedAt, endedAt, runtimeMs: Math.max(0, endedAt - startedAt) };
              noResult = await initial(nextScope, op, {
                ...opts,
                result: "none",
                onCommitted: undefined,
                onCommittedSource: undefined,
              });
              return null;
            }
            const result = await initial(nextScope, op, {
              ...opts,
              ...(cancellation && mode === "scoped-aborted" ? { signal: patchAbort.signal } : {}),
              ...(fallbackMode && cancellation
                ? {
                    workerGuard: {
                      ...opts?.workerGuard,
                      source: composeSessionSourceAssertion(
                        [opts?.workerGuard?.source],
                        (assertSources) => {
                          assertSources();
                          fallbackSourceChecks++;
                        },
                        { hasOpaqueCheck: true },
                      ),
                    },
                  }
                : {}),
              onCommitted(entry, ...rest) {
                appliedCounts.set(operationId, (appliedCounts.get(operationId) ?? 0) + 1);
                if (cancellation) {
                  if (fifoMode) {
                    expect(commitOrder).toEqual(["trajectory"]);
                    commitOrder.push("terminal");
                  }
                  committed.push(entry.lastRunId ?? "");
                }
                committedEvents.push({
                  phase,
                  cancellation,
                  operationId,
                  status: entry.status,
                  run: entry.lastRunId,
                  event: {
                    ts: op.lifecycle.event.ts,
                    startedAt: op.lifecycle.event.data?.startedAt,
                    endedAt: op.lifecycle.event.data?.endedAt,
                    stopReason: op.lifecycle.event.data?.stopReason,
                    status: op.lifecycle.event.data?.status,
                    aborted: op.lifecycle.event.data?.aborted,
                    executionStarted: op.lifecycle.event.data?.executionStarted,
                  },
                  post: {
                    sessionId: entry.sessionId,
                    updatedAt: entry.updatedAt,
                    startedAt: entry.startedAt,
                    endedAt: entry.endedAt,
                    runtimeMs: entry.runtimeMs,
                    lastActivityAt: entry.lastActivityAt,
                    lastRunErrorPresent: entry.lastRunError !== undefined,
                  },
                  failedRunEffect: rest[1]?.failedRun !== undefined,
                });
                opts?.onCommitted?.(entry, ...rest);
              },
            });
            if (cancellation && mode === "fallback-read-once") {
              secondPreviewRead = (
                await control.query<{ is_called: boolean }>(
                  `SELECT is_called FROM ${schema}.optional_read_probe`,
                )
              ).rows[0]?.is_called;
            }
            return result;
          })
          .catch((error: unknown) => {
            if (cancellation) {
              patchFailure = error;
            }
            throw error;
          });
      });
    let unknowns = 0;
    const lost = createDeferred(),
      reportLoss = createDeferred();
    const runOperation = workerStore.runSqliteWorkerStoreOperation;
    using settlementProbe = vi
      .spyOn(workerStore, "runSqliteWorkerStoreOperation")
      .mockImplementation((store, work, state, assertCurrent, factory) =>
        runOperation(
          store,
          work,
          state,
          assertCurrent,
          unconfirmed && terminalScope.getStore() && factory
            ? (retained) => {
                const bound: { admission?: SqliteWorkerOperationAdmission } = {};
                const result = factory({
                  ...retained,
                  settled: retained.settled.then(async (outcome) => {
                    const facts = bound.admission?.committed?.facts;
                    if (
                      outcome.kind !== "completed" ||
                      !isRecord(facts) ||
                      facts.kind !== "session-entry-patch-committed"
                    ) {
                      return outcome;
                    }
                    unknowns++;
                    lost.resolve();
                    await reportLoss.promise;
                    return {
                      kind: "unknown" as const,
                      error: new Error("test: native settlement unconfirmed"),
                    };
                  }),
                });
                bound.admission = result.admission;
                return result;
              }
            : factory,
        ),
      );
    void entryProbe;
    void settlementProbe;
    if (fallbackMode) {
      await annotate(JSON.stringify({ mode, phase: "fallback-gateway-starting" }));
    }
    const gw = await startGatewayWithClient({
      token: randomUUID(),
      scopes: ["operator.read", "operator.write", "operator.admin"],
      configPath: env.OPENCLAW_CONFIG_PATH,
      connectSignal: signal,
      cfg: {
        database: {
          engine: "postgres",
          postgres: {
            connection: { source: "env", provider: "default", id: "OPENCLAW_CANCEL_TEST_DSN" },
            schemaPrefix: prefix,
          },
        },
        agents: {
          defaults: {
            workspace: root,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: { [model.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
          },
          entries: { main: {} },
        },
        session: { maintenance: { mode: "warn" } },
        models: { mode: "replace", providers: { [model.providerId]: model.config } },
        gateway: { mode: "local" },
        browser: { enabled: false },
        cron: { enabled: false },
      },
      onEvent(evt) {
        const payload = evt.payload;
        if (
          evt.event === "chat" &&
          payload &&
          typeof payload === "object" &&
          "runId" in payload &&
          payload.runId === runId &&
          "sessionKey" in payload &&
          payload.sessionKey === target &&
          "state" in payload &&
          payload.state === "aborted"
        ) {
          abort.resolve();
        }
      },
    });
    const closeWithEvidence = async () => {
      shutdownStages.push({ phase: "close-start", at: performance.now() });
      try {
        await gw.server.close();
      } catch (error) {
        try {
          await annotate(
            JSON.stringify({
              mode,
              phase: "shutdown-observation",
              outcome: "failed",
              stages: shutdownStages,
              queue: inspectClose(),
            }),
          );
        } catch {}
        throw error;
      }
      await annotate(
        JSON.stringify({
          mode,
          phase: "shutdown-observation",
          outcome: "complete",
          stages: shutdownStages,
          queue: inspectClose(),
        }),
      );
    };
    cleanup.defer(async () => {
      try {
        await disconnectGatewayClient(gw.client);
      } finally {
        await closeWithEvidence();
      }
    });
    await gw.server.startupSettled;
    if (fallbackMode) {
      await annotate(JSON.stringify({ mode, phase: "fallback-gateway-ready" }));
    }
    const rpc = <T>(method: string, params: object) =>
      gw.client.request<T>(method, params, { timeoutMs: 30_000 });
    const a = (
      await rpc<{ sessionId: string }>("sessions.create", { key: target, agentId: "main" })
    ).sessionId;
    const b = (await rpc<{ sessionId: string }>("sessions.create", { key: other, agentId: "main" }))
      .sessionId;
    expect(a).not.toBe(b);
    const schemas = (
      await control.query<{ table_schema: string }>(
        "SELECT table_schema FROM information_schema.tables WHERE table_name='session_nodes' AND starts_with(table_schema,$1)",
        [prefix],
      )
    ).rows;
    expect(schemas).toHaveLength(1);
    const name = schemas[0]!.table_schema;
    expect(name).toMatch(/^[a-z0-9_]+$/);
    const schema = '"' + name + '"';
    const readRow = (key: string) =>
      observe(
        async (c) =>
          (
            await c.query<{
              pid: number;
              id: string;
              status: string | null;
              run: string | null;
              writer: string | null;
              lifecycle: string | null;
            }>(
              `SELECT pg_backend_pid() AS pid,current_session_id AS id,status,entry_json::jsonb->>'lastRunId' AS run,entry_json::jsonb->>'lifecycleRunId' AS lifecycle,entry_json::jsonb->>'activeWriterRunId' AS writer FROM ${schema}.session_nodes WHERE session_key=$1`,
              [key],
            )
          ).rows[0]!,
      );
    const row = () => readRow(target);
    const readInjectedEvent = async (sessionId: string, receipt: unknown) => {
      if (!isRecord(receipt) || typeof receipt.messageId !== "string" || !receipt.messageId) {
        throw new Error("Injection reply omitted its message identity");
      }
      const rows = await observe(
        async (c) =>
          (
            await c.query<{ session_id: string; event_id: string; reader_pid: number }>(
              `SELECT i.session_id,i.event_id,pg_backend_pid() AS reader_pid FROM ${schema}.transcript_event_identities i
        JOIN ${schema}.transcript_events e USING (session_id,seq)
        WHERE i.session_id=$1 AND i.event_type='message' AND e.message_role='assistant'`,
              [sessionId],
            )
          ).rows,
      );
      if (
        rows.length !== 1 ||
        rows[0]?.session_id !== sessionId ||
        rows[0]?.event_id !== receipt.messageId
      ) {
        throw new Error("Independent SQL row did not match the injection receipt and session");
      }
      expect(rows[0].reader_pid).toEqual(expect.any(Number));
      return { sessionId, messageId: receipt.messageId, readerPid: rows[0]!.reader_pid };
    };
    let previewSeed: string | undefined;
    let previousActivity: string | null | undefined;
    const activity = () =>
      observe(
        async (c) =>
          (
            await c.query<{ last: string | null }>(
              `SELECT last_activity_at::text AS last FROM ${schema}.session_nodes WHERE session_key=$1 AND current_session_id=$2`,
              [target, a],
            )
          ).rows[0]!.last,
      );
    if (mode === "preview-decode" || mode === "preview-cache") {
      const seeded = await rpc<{ messageId: string }>("chat.inject", {
        sessionKey: target,
        message: "Synthetic preview control.",
      });
      previewSeed = seeded.messageId;
      expect(previewSeed).toBeTruthy();
      armPreviewFailure = async () => {
        previousActivity = await activity();
        if (mode === "preview-cache") {
          await control.query(`CREATE SEQUENCE ${schema}.preview_fault_probe;
            CREATE FUNCTION ${schema}.reject_preview() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
            PERFORM nextval('${name}.preview_fault_probe'); RAISE EXCEPTION 'fixture optional preview cache refused'; END$$;
            CREATE TRIGGER preview_cache_only BEFORE UPDATE OF row_transcript_json ON ${schema}.session_windows
            FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_preview()`);
        } else {
          // Damage only the display payload of this private, already-indexed seed; its identity and row stay intact.
          const changed = await control.query(
            `UPDATE ${schema}.transcript_events SET event_json=$3,event_zstd=NULL,event_utf8_bytes=NULL
             WHERE session_id=$1 AND seq=(SELECT seq FROM ${schema}.transcript_event_identities WHERE session_id=$1 AND event_id=$2)`,
            [a, previewSeed, "fixture unreadable preview"],
          );
          expect(changed.rowCount).toBe(1);
        }
      };
    }
    await rpc("sessions.subscribe", {});
    expect(
      await rpc("chat.send", {
        sessionKey: target,
        message: stream.message,
        deliver: false,
        idempotencyKey: runId,
      }),
    ).toMatchObject({ runId, status: "started" });
    await withinTest(stream.incoming, signal);
    await expect
      .poll(row, { timeout: 10_000 })
      .toMatchObject({ id: a, writer: runId, lifecycle: runId, status: null });
    const maintenanceKey = "agent:main:scheduled";
    let scheduled: Awaited<ReturnType<typeof prepareSessionMaintenanceRequest>>;
    if (mode === "queued-maintenance") {
      const { sessionId } = await rpc<{ sessionId: string }>("sessions.create", {
        key: maintenanceKey,
        agentId: "main",
      });
      const { storePath } = await loadEntry({ agentId: "main", key: maintenanceKey, cfg: {} });
      scheduled = await prepareSessionMaintenanceRequest({
        prepared: { cfg: {}, storePath, sessionKey: maintenanceKey, timeoutMs: 60_000 },
        followupRun: createTestFollowupRun({ sessionKey: maintenanceKey, sessionId }),
        lifecycleGeneration: agentEventOwner.getAgentEventLifecycleGeneration(),
        lifecycleRevision: "retired-before-maintenance",
        sessionId,
        startedAt: Date.now(),
      });
      expect(scheduled).toBeDefined();
    }
    const loadSessions: { sessionKey: string; sessionId: string; seed: string }[] = [];
    const labelKey = "agent:main:label-target";
    if (mode === "queued-label") {
      await rpc("sessions.create", { key: labelKey, agentId: "main" });
    }
    if (withBackgroundWrites) {
      for (let i = 0; i < 4; i++) {
        const key = "agent:main:load-" + i;
        const { sessionId } = await rpc<{ sessionId: string }>("sessions.create", {
          key,
          agentId: "main",
        });
        const { messageId: seed } = await rpc<{ messageId: string }>("chat.inject", {
          sessionKey: key,
          message: "seed",
        });
        loadSessions.push({ sessionKey: key, sessionId, seed });
      }
    }
    const secondKey = "agent:main:second-held";
    let secondId: string | undefined;
    let secondSeed: string | undefined;
    let secondHolder: Promise<unknown> | undefined;
    if (mode === "two-held") {
      ({ sessionId: secondId } = await rpc<{ sessionId: string }>("sessions.create", {
        key: secondKey,
        agentId: "main",
      }));
      ({ messageId: secondSeed } = await rpc<{ messageId: string }>("chat.inject", {
        sessionKey: secondKey,
        message: "seed",
      }));
    }
    const prior = await row();
    expect(prior).toMatchObject({ id: a, writer: runId, lifecycle: runId, status: null });
    if (fallbackMode) {
      await annotate(JSON.stringify({ mode, phase: "fallback-run-ready", runId }));
    }
    const assertCommittedCancellation = () => {
      expect(cancellationOperations.size).toBe(1);
      if (mode === "scoped-no-result") {
        expect(committed).toEqual([]);
        expect(noResult).toBeUndefined();
        return;
      }
      expect(committed).toEqual([runId]);
      expect(committedEvents.filter((fact) => fact.cancellation)).toHaveLength(1);
      expect(appliedCounts.size).toBeGreaterThan(0);
      for (const count of appliedCounts.values()) {
        expect(count).toBe(1);
      }
      const primary = committedEvents.find((fact) => fact.cancellation)!;
      expect(primary).toMatchObject({
        phase: "end",
        event: { status: "cancelled", stopReason: "rpc", aborted: true },
      });
      for (const fact of committedEvents) {
        expect(fact).toMatchObject({ status: "killed", run: runId, failedRunEffect: false });
        expect(["end", "error"]).toContain(fact.phase);
        expect(fact.event.aborted).toBe(true);
        expect(fact.post.sessionId).toBe(a);
        expect(fact.post.startedAt).toBe(primary.post.startedAt);
        expect(fact.post.endedAt).toBe(fact.event.endedAt);
        expect(fact.post.runtimeMs).toBe(
          Math.max(0, Number(fact.event.endedAt) - Number(fact.event.startedAt)),
        );
        expect(fact.post.updatedAt).toBeGreaterThanOrEqual(primary.post.updatedAt);
      }
    };
    const suspensionRequestId = randomUUID();
    let locked = false;
    let suspension: string | undefined;
    const pending: Promise<unknown>[] = [];
    const watch = <T>(p: Promise<T>) => {
      pending.push(p);
      void p.catch(() => {});
      return p;
    };
    const release = createDeferred();
    let observedFinalState = false;
    cleanup.defer(async () => {
      try {
        if (locked) {
          await control.query("ROLLBACK");
        }
      } finally {
        release.resolve();
        reportLoss.resolve();
        try {
          await Promise.allSettled(pending);
          if ((disjoint || mode === "trajectory") && !observedFinalState) {
            // Preserve the original failure; eventual persistence cannot turn it into a pass.
            const [sql, drain] = await Promise.allSettled([
              row(),
              (async () => {
                suspension ??= (
                  await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
                    requestId: suspensionRequestId,
                    drain: true,
                    terminalPolicy: "preserve",
                  })
                ).suspensionId;
                return rpc("gateway.suspend.status", {
                  suspensionId: suspension,
                  includeLifecycle: true,
                });
              })(),
            ]);
            await annotate(
              JSON.stringify({
                phase: "failed-stop-after-release",
                runId,
                a,
                b,
                sql,
                drain,
                committed,
              }),
            );
          }
        } finally {
          if (suspension) {
            await rpc("gateway.suspend.resume", { suspensionId: suspension });
          }
        }
      }
    });
    const file = resolveOpenClawAgentSqlitePath({ agentId: "main" });
    const trajectory = trajectoryMode
      ? await createSqliteTrajectoryRuntimeSink({
          env: process.env,
          maxRuntimeFileBytes: 1024 * 1024,
          sessionId: a,
          sessionKey: target,
          sessionTarget: { agentId: "main", sessionId: a, sessionKey: target, storePath: file },
        })
      : undefined;
    const trajectoryEvent = createTrajectoryEvent({
      sessionId: a,
      runId,
      seq: 1,
      type: "terminal-flush",
      ts: new Date().toISOString(),
    });
    const observeTrajectoryCommit = async () => {
      const rows = await observe(
        async (c) =>
          (
            await c.query<{ event: unknown }>(
              "SELECT event_json::jsonb AS event FROM " +
                schema +
                ".trajectory_runtime_events WHERE session_id=$1 AND run_id=$2 AND event_json::jsonb->>'type'=$3",
              [a, runId, trajectoryEvent.type],
            )
          ).rows,
      );
      expect(rows).toEqual([{ event: trajectoryEvent }]);
      expect(committed).toEqual([]);
    };
    let trajectoryFlush: Promise<void> | undefined;
    let trajectoryFlushed = false;
    const describeQueue = () => {
      const queue = agentDatabaseWriteAdmissionState.queues.get(file);
      return {
        active: queue?.holder?.operation,
        label: queue?.holder?.operationLabel,
        pending: queue?.pending.map((task) => ({
          owner: queueTasks.get(task),
          keys: task.keys && [...task.keys],
          sharedKeys: task.sharedKeys && [...task.sharedKeys],
          alternatives: task.alternatives,
        })),
      };
    };
    inspectClose = describeQueue;
    let holder: Promise<unknown> | undefined,
      holderPid: number | undefined,
      waiter: number | undefined;
    const holdFallback = async () => {
      const active = createDeferred();
      holder = watch(
        detachedOwner.runInDetachedAsyncContext(() =>
          runOpenClawAgentWriteAdmission({ agentId: "main", path: file }, async () => {
            active.resolve();
            await release.promise;
          }),
        ),
      );
      await withinTest(active.promise, signal);
    };
    if (
      mode === "same-session" ||
      disjoint ||
      mode === "trajectory" ||
      mode === "trajectory-same-session"
    ) {
      await control.query("BEGIN");
      locked = true;
      const same = mode === "same-session" || mode === "trajectory-same-session";
      holderPid = (
        await control.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
          [same ? a : b],
        )
      ).rows[0]!.pid;
      holder = watch(
        rpc("chat.inject", { sessionKey: same ? target : other, message: "held append" }),
      );
      await expect
        .poll(
          async () => {
            const wait = await observe(
              async (c) =>
                (
                  await c.query<{ pid: number }>(
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                    [holderPid],
                  )
                ).rows,
            );
            if (wait.length === 1) {
              waiter = wait[0]!.pid;
            }
            return wait.length;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
      if (secondId) {
        await control.query(
          `SELECT 1 FROM ${schema}.session_windows WHERE session_id=$1 FOR UPDATE`,
          [secondId],
        );
        secondHolder = watch(rpc("chat.inject", { sessionKey: secondKey, message: "held append" }));
        await expect
          .poll(
            () =>
              observe(
                async (c) =>
                  (
                    await c.query(
                      "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                      [holderPid],
                    )
                  ).rowCount,
              ),
            { timeout: 10_000 },
          )
          .toBe(2);
      }
    } else if (mode === "maintenance" || mode === "trajectory-maintenance") {
      const active = createDeferred();
      holder = watch(
        runOpenClawAgentWriteAdmission({ agentId: "main", path: file }, async () => {
          active.resolve();
          await release.promise;
        }),
      );
      await withinTest(active.promise, signal);
    } else if (mode === "rollback" || mode === "drain" || mode === "close") {
      const statement =
        mode === "rollback"
          ? "RAISE EXCEPTION 'test terminal COMMIT refused';"
          : "PERFORM pg_advisory_xact_lock(82871,18);";
      await control.query(
        `CREATE FUNCTION ${schema}.terminal_test() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${statement} RETURN NEW; END$$`,
      );
      await control.query(
        `CREATE CONSTRAINT TRIGGER terminal_test AFTER UPDATE ON ${schema}.session_nodes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status='killed') EXECUTE FUNCTION ${schema}.terminal_test()`,
      );
      if (mode === "drain" || mode === "close") {
        await control.query("BEGIN");
        locked = true;
        await control.query("SELECT pg_advisory_xact_lock(82871,18)");
        holderPid = (await control.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]!.pid;
      }
    }
    if (mode === "trajectory-nested") {
      expect(trajectory).toBeTruthy();
      trajectory!.write(trajectoryEvent, JSON.stringify(trajectoryEvent));
      const order: string[] = [];
      let follower: Promise<void> | undefined;
      try {
        await watch(
          runOpenClawAgentWriteAdmission({ agentId: "main", path: file }, async () => {
            follower = watch(
              detachedOwner.runInDetachedAsyncContext(() =>
                runOpenClawAgentWriteAdmission({ agentId: "main", path: file }, async () => {
                  order.push("follower");
                }),
              ),
            );
            trajectoryFlush = watch(
              nestedTrajectoryScope.run(true, () =>
                trajectory!.flush().then(() => {
                  trajectoryFlushed = true;
                }),
              ),
            );
            try {
              await withinTest(trajectoryFlush, AbortSignal.any([signal, nestedQueueAbort.signal]));
              const rows = await observe(
                async (c) =>
                  (
                    await c.query<{ event: unknown }>(
                      "SELECT event_json::jsonb AS event FROM " +
                        schema +
                        ".trajectory_runtime_events WHERE session_id=$1 AND run_id=$2 AND event_json::jsonb->>'type'=$3",
                      [a, runId, trajectoryEvent.type],
                    )
                  ).rows,
              );
              expect(rows).toEqual([{ event: trajectoryEvent }]);
              order.push("nested-committed");
              expect(order).toEqual(["nested-committed"]);
              await annotate(
                JSON.stringify({
                  phase: "nested-trajectory-before-owner-release",
                  rows: rows.length,
                  trajectoryFlushed,
                  order,
                }),
              );
            } catch (error) {
              await annotate(
                JSON.stringify({
                  phase: "nested-trajectory-self-wait",
                  witness: nestedQueueWitness,
                  trajectoryFlushed,
                  order,
                }),
              );
              throw error;
            }
          }),
        );
      } catch (error) {
        await Promise.allSettled([trajectoryFlush, follower]);
        const cancellation = await Promise.allSettled([
          rpc("chat.abort", { sessionKey: target, runId, userInitiated: true }),
        ]);
        await annotate(
          JSON.stringify({
            phase: "nested-trajectory-after-owner-release",
            trajectoryFlushed,
            order,
            cancelled: cancellation[0]?.status,
          }),
        );
        throw error;
      }
      await follower;
      expect(order).toEqual(["nested-committed", "follower"]);
      expect(nestedQueueWitness).toBeUndefined();
    }
    if (trajectoryMode && mode !== "trajectory-nested") {
      expect(trajectory).toBeTruthy();
      trajectory!.write(trajectoryEvent, JSON.stringify(trajectoryEvent));
      trajectoryFlush = watch(
        trajectoryWriteScope.run(true, () =>
          trajectory!.flush().then(() => {
            trajectoryFlushed = true;
          }),
        ),
      );
      // Admission or completion must be observed before cancellation is submitted.
      await expect
        .poll(
          () =>
            fifoMode
              ? Boolean(
                  fifoTasks.trajectory &&
                  agentDatabaseWriteAdmissionState.queues
                    .get(file)
                    ?.pending.some((task) => task === fifoTasks.trajectory),
                )
              : trajectoryFlushed ||
                (agentDatabaseWriteAdmissionState.queues.get(file)?.pending.length ?? 0) > 0,
          { timeout: 8_000 },
        )
        .toBe(true);
    }
    if (mode === "trajectory") {
      try {
        await withinTest(trajectoryFlush!, signal);
        await observeTrajectoryCommit();
        expect(scheduleRetention).not.toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: a }),
        );
      } finally {
        await annotate(
          JSON.stringify({
            phase: "trajectory-before-stop",
            trajectoryFlushed,
            queue: describeQueue(),
          }),
        );
      }
    }
    let replied = false;
    if (fallbackMode) {
      await annotate(JSON.stringify({ mode, phase: "fallback-stop-requested" }));
    }
    const selectedStream = stream.issue();
    if (
      mode === "initial-read-missing" ||
      mode === "initial-read-other-incarnation" ||
      mode === "initial-read-legacy-revision" ||
      mode === "initial-read-projection-off" ||
      failedLookup ||
      matchingOptOut ||
      physicalCase
    ) {
      if (mode === "initial-read-projection-off" || matchingOptOut) {
        registerAgentRunContext(
          runId,
          { projectSessionLifecycle: false },
          getAgentRunContextOwnership(runId)?.exclusiveClaimId,
        );
        expect(getAgentRunContext(runId)?.projectSessionLifecycle).toBe(false);
      }
      const beforeOther = await readRow(other);
      const notify = vi.spyOn(stopNotification, "notifySessionRunStopped");
      const original = stopSnapshot.prepareChatAbortSessionSnapshot;
      const lookups: Array<{ key: string; id?: string; revision?: string; error?: string }> = [];
      const snapshotProbe = vi
        .spyOn(stopSnapshot, "prepareChatAbortSessionSnapshot")
        .mockImplementation(async (params) => {
          const result = await snapshotRead.run(true, () => original(params));
          lookups.push({
            key: params.key,
            ...(result.ok
              ? {
                  id: result.value.entry?.sessionId,
                  revision: result.value.entry?.lifecycleRevision,
                }
              : { error: String(result.error) }),
          });
          if (physicalCase) {
            if (!result.ok || !result.value.capturedReadSource || !result.value.entry) {
              throw new Error("The fixture did not select a physical row");
            }
            const source = result.value.capturedReadSource;
            if (params.key !== target) {
              expect(alternateLookup && params.key === other).toBe(true);
              return {
                ok: true,
                value: {
                  ...result.value,
                  capturedReadSource: { ...source, databaseIdentity: "other-request-fixture" },
                },
              };
            }
            expect(result.value.entry).toMatchObject({
              sessionId: a,
              activeWriterRunId: runId,
              lifecycleRunId: runId,
            });
            expect(result.value.entry.lifecycleRevision).toBeTruthy();
            expect(source.databaseIdentity).toBeTruthy();
            expect(source.databaseBirthtime).toBeTruthy();
            initialSource =
              mode === "initial-source-missing"
                ? undefined
                : {
                    ...source,
                    ...(mode === "initial-source-identity"
                      ? { databaseIdentity: "different-fixture-identity" }
                      : {}),
                    ...(mode === "initial-source-birthtime"
                      ? { databaseBirthtime: "different-fixture-birthtime" }
                      : {}),
                    ...(mode === "initial-source-path" ? { path: source.path + ".other" } : {}),
                    ...(mode === "initial-source-agent" ? { agentId: "other-fixture-agent" } : {}),
                  };
            return { ok: true, value: { ...result.value, capturedReadSource: initialSource } };
          }
          if (failedLookup || matchingOptOut) {
            return result;
          }
          if (!result.ok || result.value.entry?.sessionId !== a || params.key !== target) {
            throw new Error("Initial Stop fixture did not read the active target");
          }
          expect(result.value.entry.activeWriterRunId).toBe(runId);
          return {
            ok: true,
            value: {
              ...result.value,
              entry:
                mode === "initial-read-legacy-revision"
                  ? { ...result.value.entry, lifecycleRevision: undefined }
                  : mode === "initial-read-other-incarnation"
                    ? { ...result.value.entry, sessionId: b }
                    : undefined,
            },
          };
        });
      let publicAborted = false;
      let providerClosed = false;
      let stopped = false;
      void abort.promise.then(() => {
        publicAborted = true;
      });
      void selectedStream.closed.then(
        () => {
          providerClosed = true;
        },
        () => {},
      );
      try {
        const [attempt] = await Promise.allSettled([
          rpc("chat.abort", {
            sessionKey: alternateLookup ? other : target,
            runId,
            userInitiated: true,
          }),
        ]);
        stopped =
          attempt.status === "fulfilled" &&
          isRecord(attempt.value) &&
          attempt.value.aborted === true;
        if (
          failedLookup ||
          matchingOptOut ||
          physicalCase ||
          (stopped &&
            (mode === "initial-read-legacy-revision" || mode === "initial-read-projection-off"))
        ) {
          await withinTest(Promise.all([selectedStream.closed, abort.promise]), signal);
        }
        const [after, afterOther] = await Promise.all([row(), readRow(other)]);
        const notificationCount = notify.mock.calls.filter(([n]) =>
          [...n.runIds].includes(runId),
        ).length;
        await annotate(
          JSON.stringify({
            mode,
            runId,
            prior,
            beforeOther,
            after,
            afterOther,
            initialReads: snapshotProbe.mock.calls.length,
            lookups,
            publications,
            missingProjectionReads,
            committedEvents,
            result:
              attempt.status === "fulfilled"
                ? attempt.value
                : {
                    code: (attempt.reason as { code?: string }).code,
                    message: String(attempt.reason),
                  },
            notificationCount,
            publicAborted,
            providerClosed,
            committed: [...committed],
          }),
        );
        expect(snapshotProbe).toHaveBeenCalledTimes(alternateLookup ? 2 : 1);
        expect(afterOther).toMatchObject({
          id: b,
          status: beforeOther.status,
          run: beforeOther.run,
          writer: beforeOther.writer,
          lifecycle: beforeOther.lifecycle,
        });
        if (physicalCase) {
          expect(lookups.map(({ key }) => key)).toEqual(
            alternateLookup ? [other, target] : [target],
          );
          expect(notificationCount).toBe(1);
          expect(providerClosed).toBe(true);
          expect(publicAborted).toBe(true);
          if (sameStore) {
            expect(attempt).toMatchObject({
              status: "fulfilled",
              value: { aborted: true, runIds: [runId] },
            });
            expect(after).toMatchObject({ id: a, status: "killed", run: runId });
            expect(committed).toEqual([runId]);
          } else {
            expect(attempt).toMatchObject({ status: "rejected", reason: { code: "UNAVAILABLE" } });
            expect(stopped).toBe(false);
            expect(after).toMatchObject({
              id: prior.id,
              status: prior.status,
              run: prior.run,
              writer: prior.writer,
              lifecycle: prior.lifecycle,
            });
            expect(committed).toEqual([]);
          }
          expect(publicationSource).toEqual(initialSource);
          if (initialSource) {
            expect(publicationSource).not.toBe(initialSource);
            expect(Object.isFrozen(publicationSource)).toBe(true);
          }
          return;
        }
        if (failedLookup || matchingOptOut) {
          expect(notificationCount).toBe(1);
          expect(providerClosed && publicAborted).toBe(true);
          expect(after).toMatchObject({
            id: a,
            status: prior.status,
            run: prior.run,
            writer: runId,
            lifecycle: runId,
          });
          expect(committedEvents).toEqual([]);
          if (failedLookup) {
            expect(lookups).toEqual([
              ...(selectedLookupError ? [expect.objectContaining({ key: other, id: b })] : []),
              { key: target, error: String(lookupError) },
            ]);
            expect(missingProjectionReads).toBeGreaterThan(0);
            expect(publications).toEqual([{ revision: undefined, reserved: false }]);
            expect(attempt).toMatchObject({
              status: "rejected",
              reason: {
                code: "UNAVAILABLE",
                message: expect.stringContaining(lookupError.message),
              },
            });
          } else {
            const revision = lookups[0]?.revision;
            expect(lookups).toEqual([{ key: target, id: a, revision }]);
            expect(revision).toBeTruthy();
            expect(attempt).toMatchObject({
              status: "fulfilled",
              value: { ok: true, aborted: true, runIds: [runId] },
            });
            expect(publications).toEqual([{ revision, reserved: false }]);
          }
          return;
        }
        if (mode === "initial-read-legacy-revision" || mode === "initial-read-projection-off") {
          expect(attempt).toMatchObject({
            status: "fulfilled",
            value: { ok: true, aborted: true, runIds: [runId] },
          });
          expect(notificationCount).toBe(1);
          expect(publicAborted).toBe(true);
          expect(providerClosed).toBe(true);
          if (mode === "initial-read-legacy-revision") {
            expect(after).toMatchObject({ id: a, status: "killed", run: runId });
          } else {
            expect(committed).toEqual([]);
            expect(after).toMatchObject({ id: a, status: prior.status, run: prior.run });
          }
          return;
        }
        expect(attempt).toMatchObject({ status: "rejected", reason: { code: "INVALID_REQUEST" } });
        expect(notificationCount).toBe(0);
        expect(publicAborted).toBe(false);
        expect(providerClosed).toBe(false);
        expect(committed).toEqual([]);
        expect(after).toMatchObject({
          id: a,
          status: prior.status,
          run: prior.run,
          writer: runId,
          lifecycle: runId,
        });
      } finally {
        snapshotProbe.mockRestore();
        notify.mockRestore();
        if (!stopped && !providerClosed) {
          // A refusal leaves the original run live. Close it normally after collecting the evidence.
          const cleanupReply = await rpc("chat.abort", {
            sessionKey: target,
            runId,
            userInitiated: true,
          });
          if (isRecord(cleanupReply) && cleanupReply.aborted === true) {
            await withinTest(selectedStream.closed, signal);
          }
        }
      }
      return;
    }
    const finishMaintenanceRead = createDeferred();
    if (scheduled) {
      let reading = false;
      const read = maintenanceReads.withSessionEntryReadOnlyInWorker;
      probes.use(
        vi
          .spyOn(maintenanceReads, "withSessionEntryReadOnlyInWorker")
          .mockImplementation(async (input, assertCurrent, consume, prepareSource, lane) => {
            if (input.sessionKey === maintenanceKey) {
              reading = true;
              await finishMaintenanceRead.promise;
            }
            return read(input, assertCurrent, consume, prepareSource, lane);
          }),
      );
      probes.defer(() => finishMaintenanceRead.resolve());
      const request = scheduled;
      withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () => scheduleSessionMaintenance(request),
      );
      await expect.poll(() => reading, { timeout: 8_000 }).toBe(true);
    }
    let labelEdit: Promise<unknown> | undefined;
    if (mode === "queued-label") {
      labelEdit = watch(rpc("sessions.patch", { key: labelKey, label: "independent edit" }));
      await expect
        .poll(
          () =>
            agentDatabaseWriteAdmissionState.queues.get(file)?.pending.some((task) => !task.keys),
          { timeout: 8_000 },
        )
        .toBe(true);
    }
    const background = loadSessions.map(({ sessionKey, sessionId, seed }) =>
      watch(
        (async () => {
          const ids = new Set<string>();
          for (let i = 0; i < 4; i++) {
            const reply = await rpc<{ messageId: string }>("chat.inject", {
              sessionKey,
              message: "load " + i,
            });
            ids.add(reply.messageId);
          }
          expect(ids.size).toBe(4);
          const stored = await observe(
            async (db) =>
              (
                await db.query<{ event_id: string }>(
                  `SELECT event_id FROM ${schema}.transcript_event_identities WHERE session_id=$1 AND event_type='message' ORDER BY seq`,
                  [sessionId],
                )
              ).rows,
          );
          expect(stored.map((record) => record.event_id)).toEqual([seed, ...ids]);
        })(),
      ),
    );
    const issuedAt = performance.now();
    let replyMs: number | undefined;
    const stop = watch(
      rpc("chat.abort", { sessionKey: target, runId, userInitiated: true })
        .then((result) => {
          replyMs = performance.now() - issuedAt;
          replied = true;
          return result;
        })
        .catch(async (error: unknown) => {
          if (mode === "trajectory") {
            await annotate(
              JSON.stringify({
                phase: "trajectory-stop-failure",
                trajectoryFlushed,
                queue: describeQueue(),
              }),
            );
          }
          throw error;
        }),
    );
    if (scheduled) {
      try {
        await Promise.all(background);
      } finally {
        finishMaintenanceRead.resolve();
      }
    }
    if (secondId || labelEdit || scheduled) {
      await expect
        .poll(row, { timeout: 8_000 })
        .toMatchObject({ id: a, status: "killed", run: runId });
      expect(
        await observe(
          async (c) =>
            (
              await c.query(
                "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
                [holderPid],
              )
            ).rowCount,
        ),
      ).toBe(secondId ? 2 : 1);
    }
    if (fallbackMode) {
      await withinTest(
        awaitGateBeforeSettlement(
          fallbackRead.promise,
          stop,
          "Stop settled without entering the required exclusive fallback",
        ),
        signal,
      );
    }
    await withinTest(
      Promise.all([
        abort.promise,
        selectedStream.closed,
        selectionMode
          ? awaitGateBeforeSettlement(
              selectionRead.promise,
              stop,
              "Stop settled before the initial cancellation selection was observed",
            )
          : missingReceipt
            ? awaitGateBeforeSettlement(
                missingSaveObserved.promise,
                stop,
                "Stop settled without observing the omitted reserved event",
              )
            : entered.promise,
      ]),
      signal,
    );
    stream.checkClosed();
    if (missingReceipt) {
      expect(droppedCancellationEvents.size).toBe(1);
      expect(droppedCancellationCallbacks).toBeGreaterThan(0);
      const saved = await row();
      await annotate(
        JSON.stringify({
          mode,
          phase: "reserved-cancellation-save-missing",
          runId,
          saved,
          droppedCancellationCallbacks,
        }),
      );
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      expect(replied).toBe(false);
      expect(cancellationOperations.size).toBe(0);
      expect(committed).toEqual([]);
      await annotate(
        JSON.stringify({
          mode,
          phase: "missing-reserved-save-refused",
          runId,
          saved,
          committed,
          events,
        }),
      );
      return;
    }
    if (selectionMode) {
      expect(selectionPublications).toBe(1);
      expect(selectionReads).toBe(1);
      expect(selectionObserved?.sessionId).toBe(a);
    }
    if (mode === "selection-other-target" || mode === "selection-foreign-source") {
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(replied).toBe(false);
      expect(events.filter((phase) => phase === "end")).toEqual([]);
      expect(committed).toEqual([]);
      return;
    }
    if (mode === "selection-missing") {
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      await annotate(JSON.stringify({ mode, phase: "missing-target-refused" }));
      return;
    }
    if (deferredReceipt) {
      await expect.poll(() => retainedEvents.filter(({ exact }) => exact).length).toBe(1);
      const reserved = retainedEvents.find(({ exact }) => exact)!;
      expect(reserved.event).toMatchObject({
        runId,
        stream: "lifecycle",
        data: { phase: "end", status: "cancelled", aborted: true, stopReason: "rpc" },
      });
      expect(deletionOwner?.terminalWrites?.has(reserved.write)).toBe(true);
      expect(new Set(retainedEvents.map(({ event }) => event)).size).toBe(retainedEvents.length);
      expect(new Set(retainedEvents.map(({ write }) => write)).size).toBe(retainedEvents.length);
      expect(deletionOwner?.terminalWrites).toEqual(
        new Set(retainedEvents.map(({ write }) => write)),
      );
      for (const observed of retainedEvents) {
        expect(observed.event).toMatchObject({ runId, stream: "lifecycle" });
        expect(observed.event.data?.phase).toMatch(/^(?:end|error)$/);
      }
      const saved = await row();
      expect(committed).toEqual([]);
      expect(saved.status).not.toBe("killed");
      expect(saved.run).not.toBe(runId);
      await annotate(
        JSON.stringify({
          mode,
          phase: "reserved-cancellation-retained-not-committed",
          retainedWrites: deletionOwner?.terminalWrites?.size,
          reservedRegistrations: retainedEvents.filter(({ exact }) => exact).length,
          distinctEvents: new Set(retainedEvents.map(({ event }) => event)).size,
          terminalEvents: retainedEvents.map(({ event, exact }) => ({
            exact,
            phase: event.data?.phase,
            status: event.data?.status,
            stopReason: event.data?.stopReason,
          })),
          saved,
          committed,
        }),
      );
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      expect(replied).toBe(false);
      await annotate(JSON.stringify({ mode, phase: "deferred-reserved-save-refused" }));
      if (mode === "receipt-replay-current") {
        expect(
          cancellationPublisher.getTerminalCancellationReceiptIdentity(reserved.event),
        ).toEqual({
          sessionId: a,
          lifecycleRevision: selectionObserved?.revision,
        });
        expect(
          cancellationPublisher.getTerminalCancellationReceiptIdentity({ ...reserved.event }),
        ).toBeUndefined();
      }
      const postimageReplay =
        mode === "receipt-replay-settled" ||
        mode === "receipt-replay-incomplete" ||
        mode === "receipt-replay-foreign-run" ||
        mode === "receipt-replay-settled-lease-loss" ||
        mode === "receipt-replay-settled-source-change";
      const durableVersion = () =>
        observe(
          async (c) =>
            (
              await c.query<{ version: string; entry: Record<string, unknown> }>(
                `SELECT xmin::text AS version, entry_json::jsonb AS entry FROM ${schema}.session_nodes WHERE session_key=$1`,
                [target],
              )
            ).rows[0],
        );
      const pendingOwner = deletionOwner!;
      if (mode === "receipt-replay-new-claim") {
        registry.clearAgentRunContext(runId, reserved.event.lifecycleGeneration);
        const successor = registry.claimAgentRunContext(
          runId,
          {
            sessionId: a,
            sessionKey: target,
            agentId: "main",
            lifecycleGeneration: reserved.event.lifecycleGeneration,
          },
          { trackOwner: true, ownsContext: true, exclusive: true },
        );
        expect(successor).toBeTruthy();
        cleanup.defer(() => registry.releaseAgentRunContext(runId, successor));
      }
      deletionAdmission.sessionWorkAdmissionClosures.delete(pendingOwner);
      try {
        if (postimageReplay) {
          await entryOwner.patchSessionEntryCore(
            { agentId: "main", sessionKey: target, storePath: file },
            () => ({
              status: mode === "receipt-replay-incomplete" ? "done" : "killed",
              abortedLastRun: true,
              lifecycleRunId: undefined,
              lastRunId: mode === "receipt-replay-foreign-run" ? "different-run" : runId,
            }),
          );
        } else if (mode === "receipt-deferred") {
          await entryOwner.patchSessionEntryCore(
            { agentId: "main", sessionKey: target, storePath: file },
            () => ({ lifecycleRevision: "successor-revision", activeWriterRunId: "successor" }),
          );
        }
      } finally {
        deletionAdmission.sessionWorkAdmissionClosures.add(pendingOwner);
      }
      let replayGuardChecks = 0;
      // Exercise the exact closure registered for deletion replay, outside its publishing context.
      deletionAdmission.sessionWorkAdmissionClosures.delete(pendingOwner);
      try {
        const denied = new Error("fixture: rollback lease lost");
        const before = postimageReplay ? await durableVersion() : undefined;
        const attempts = () =>
          entryProbe.mock.calls.filter(([, op]) => cancellationOperations.has(op)).length;
        const beforeAttempts = attempts();
        if (postimageReplay) {
          expect(before?.entry).toMatchObject({
            sessionId: a,
            lifecycleRevision: selectionObserved?.revision,
            lastRunId: mode === "receipt-replay-foreign-run" ? "different-run" : runId,
            status: mode === "receipt-replay-incomplete" ? "done" : "killed",
          });
          expect(before?.entry.lifecycleRunId).toBeUndefined();
        }
        if (mode === "receipt-replay-settled-source-change") {
          vi.mocked(
            sessionReadOwner.loadGatewaySessionEntryReadOnlyInWorker,
          ).mockImplementationOnce(async (...args) => {
            const loaded = await loadEntry(...args);
            if (!loaded.capturedReadSource) {
              throw new Error("Postimage fixture has no captured source");
            }
            return {
              ...loaded,
              capturedReadSource: {
                ...loaded.capturedReadSource,
                databaseBirthtime: "other-fixture-store",
              },
            };
          });
        }
        const replay = reserved.write.persist(() => {
          if (
            mode === "receipt-replay-guard-error" ||
            (mode === "receipt-replay-settled-lease-loss" && replayGuardChecks === 1)
          ) {
            throw denied;
          }
          replayGuardChecks++;
        });
        if (postimageReplay) {
          if (mode === "receipt-replay-settled") {
            await expect(replay).resolves.toBeUndefined();
            expect(replayGuardChecks).toBeGreaterThanOrEqual(2);
            expect(attempts()).toBe(beforeAttempts);
          } else if (mode === "receipt-replay-settled-lease-loss") {
            await expect(replay).rejects.toThrow(denied.message);
            expect(attempts()).toBe(beforeAttempts);
          } else if (mode === "receipt-replay-settled-source-change") {
            await expect(replay).rejects.toThrow("original physical target");
            expect(attempts()).toBe(beforeAttempts);
          } else {
            await expect(replay).rejects.toThrow();
          }
          expect(committed).toEqual([]);
          expect(await durableVersion()).toEqual(before);
          expect(replied).toBe(false);
        } else if (mode === "receipt-replay-guard-error") {
          await expect(replay).rejects.toThrow(denied.message);
          expect(committed).toEqual([]);
        } else if (mode === "receipt-replay-new-claim") {
          await replay;
          expect(await row()).toMatchObject({ id: a, writer: runId, status: saved.status });
          expect(committed).toEqual([]);
        } else if (mode === "receipt-deferred") {
          await replay;
          expect(await row()).toMatchObject({ id: a, writer: "successor" });
          expect(committed).toEqual([]);
        } else {
          await replay;
          expect(await row()).toMatchObject({ id: a, status: "killed", run: runId });
          expect(committed).toEqual([runId]);
          expect(replayGuardChecks).toBeGreaterThan(0);
        }
      } finally {
        deletionAdmission.sessionWorkAdmissionClosures.add(pendingOwner);
      }
      return;
    }
    if (selectionRefusal) {
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      const saved = await row();
      const identity = await observe(
        async (c) =>
          (
            await c.query<{ writer: string | null; revision: string | null }>(
              `SELECT entry_json::jsonb->>'activeWriterRunId' AS writer,entry_json::jsonb->>'lifecycleRevision' AS revision FROM ${schema}.session_nodes WHERE session_key=$1 AND current_session_id=$2`,
              [target, a],
            )
          ).rows[0]!,
      );
      expect(identity).toEqual({
        writer: selectionObserved?.writer ?? null,
        revision: selectionObserved?.revision ?? null,
      });
      expect(saved.run).not.toBe(runId);
      expect(saved.status).not.toBe("killed");
      await annotate(
        JSON.stringify({
          mode,
          phase: "stale-initial-selection-refused",
          runId,
          a,
          saved,
          identity,
          committed,
        }),
      );
      return;
    }
    if (fallbackMode) {
      await annotate(JSON.stringify({ mode, phase: "fallback-read-observed" }));
      expect(fallbackActivityReads).toBe(1);
      if (mode === "fallback-queue" || mode === "fallback-owner-queue") {
        await expect
          .poll(
            () =>
              Boolean(
                fallbackQueueTask &&
                agentDatabaseWriteAdmissionState.queues
                  .get(file)
                  ?.pending.some((task) => task === fallbackQueueTask),
              ),
            { timeout: 8_000 },
          )
          .toBe(true);
        expect(committed).toEqual([]);
        expect(replied).toBe(false);
        if (mode === "fallback-owner-queue") {
          fallbackOwnerCurrent = false;
        } else {
          agentEventOwner.rotateAgentEventLifecycleGeneration();
        }
        release.resolve();
        await holder;
      }
    }
    if (
      mode === "scoped-aborted" ||
      fallbackOwnerMode ||
      mode === "fallback-activity" ||
      mode === "fallback-queue" ||
      mode === "rollback" ||
      mode === "stale-run" ||
      mode === "stale-generation" ||
      mode === "stale-source" ||
      unconfirmed
    ) {
      if (unconfirmed) {
        await withinTest(lost.promise, signal);
        const sus = await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
          requestId: suspensionRequestId,
          drain: true,
          terminalPolicy: "preserve",
        });
        suspension = sus.suspensionId;
        const st = await rpc<{ status: string; writeCustody: unknown[] }>(
          "gateway.suspend.status",
          { suspensionId: sus.suspensionId, includeLifecycle: true },
        );
        expect(st.status).not.toBe("ready");
        expect(st.writeCustody.length).toBeGreaterThan(0);
        expect(committed).toEqual([]);
        expect(replied).toBe(false);
        reportLoss.resolve();
      }
      await expect(stop).rejects.toMatchObject({ code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      if (fallbackOwnerMode) {
        expect(fallbackOwnerCurrent).toBe(false);
        expect(fallbackOwnerRefusals).toBeGreaterThan(0);
      }
      if (mode === "scoped-aborted") {
        expect(patchAbort.signal.aborted).toBe(true);
        expect(patchFailure).toBeDefined();
      }
      if (mode === "scoped-release-error") {
        expect(releaseFailures).toBe(1);
        expect(hasSqliteWorkerOutcomeUnknown(patchFailure)).toBe(true);
        expect(patchFailure).toBeInstanceOf(AggregateError);
        if (!(patchFailure instanceof AggregateError)) {
          throw new Error("Patch and cleanup did not retain both failures");
        }
        expect(patchFailure.errors).toContain(releaseFailure);
        expect(hasSqliteWorkerOutcomeUnknown(patchFailure.cause)).toBe(true);
      }
      const saved = await row();
      expect(events.filter((phase) => phase === "end")).toHaveLength(1);
      if (mode === "stale-run") {
        expect(saved).toMatchObject({ writer: "successor", lifecycle: "successor" });
      }
      if (!unconfirmed) {
        expect(saved.run).not.toBe(runId);
        expect(saved.status).not.toBe("killed");
      } else {
        expect(unknowns).toBe(1);
        expect(saved).toMatchObject({ id: a, status: "killed", run: runId });
      }
      await annotate(JSON.stringify({ mode, runId, a, saved, committed, events }));
      return;
    }
    if (
      mode === "same-session" ||
      mode === "maintenance" ||
      mode === "trajectory-same-session" ||
      mode === "trajectory-maintenance"
    ) {
      await expect
        .poll(
          () =>
            fifoMode
              ? Boolean(
                  fifoTasks.terminal &&
                  agentDatabaseWriteAdmissionState.queues
                    .get(file)
                    ?.pending.some((task) => task === fifoTasks.terminal),
                )
              : agentDatabaseWriteAdmissionState.queues
                  .get(file)
                  ?.pending.some((t) => t.keys?.has("pg-session-id:" + a)),
          { timeout: 8_000 },
        )
        .toBe(true);
      if (fifoMode) {
        const queuedTasks = agentDatabaseWriteAdmissionState.queues.get(file)!.pending;
        expect(fifoTasks.trajectory).toBeDefined();
        expect(fifoTasks.terminal).toBeDefined();
        expect(fifoTasks.trajectory).not.toBe(fifoTasks.terminal);
        expect(
          queuedTasks.findIndex((task) => task === fifoTasks.trajectory),
        ).toBeGreaterThanOrEqual(0);
        expect(queuedTasks.findIndex((task) => task === fifoTasks.trajectory)).toBeLessThan(
          queuedTasks.findIndex((task) => task === fifoTasks.terminal),
        );
        expect(commitOrder).toEqual([]);
      }
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      expect(await row()).toMatchObject({ id: a, writer: runId, lifecycle: runId, status: null });
      if (trajectoryMode) {
        expect(trajectoryFlushed).toBe(false);
        expect(
          await observe(
            async (c) =>
              (
                await c.query(
                  `SELECT count(*)::int AS count FROM ${schema}.trajectory_runtime_events WHERE session_id=$1 AND run_id=$2 AND event_json::jsonb->>'type'=$3`,
                  [a, runId, trajectoryEvent.type],
                )
              ).rows[0]?.count,
          ),
        ).toBe(0);
      }
      if (locked) {
        await control.query("ROLLBACK");
        locked = false;
      }
      release.resolve();
      await holder;
    }
    if (mode === "drain" || mode === "close") {
      await expect
        .poll(
          () =>
            observe(
              async (c) =>
                (
                  await c.query(
                    "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND upper(ltrim(query)) LIKE 'COMMIT%'",
                    [holderPid],
                  )
                ).rowCount,
            ),
          { timeout: 8_000 },
        )
        .toBe(1);
      let assertRetired: (() => void) | undefined;
      let closing: Promise<boolean> | undefined,
        joined = false;
      if (mode === "close") {
        const handle = captureOpenClawAgentDatabaseExecution({ agentId: "main", path: file });
        const claim = handle.captureGenerationClaim();
        claim.assertCurrent();
        cleanup.defer(() => handle.release());
        assertRetired = () => expect(() => claim.assertCurrent()).toThrow();

        closing = watch(
          closeOpenClawAgentDatabaseByPathAsync(file, "main").then((value) => {
            joined = true;
            return value;
          }),
        );
        await expect
          .poll(() => isAgentDatabaseClosing({ path: file, agentId: "main" }), { timeout: 5_000 })
          .toBe(true);
        expect(joined).toBe(false);
      } else {
        suspension = (
          await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
            requestId: suspensionRequestId,
            drain: true,
            terminalPolicy: "preserve",
          })
        ).suspensionId;
        const state = await rpc<{ status: string; writeCustody: unknown[] }>(
          "gateway.suspend.status",
          { suspensionId: suspension, includeLifecycle: true },
        );
        expect(state.status).not.toBe("ready");
        expect(state.writeCustody.length).toBeGreaterThan(0);
      }
      expect(replied).toBe(false);
      expect(committed).toEqual([]);
      expect(await row()).toMatchObject({ id: a, status: null });
      await control.query("ROLLBACK");
      locked = false;
      if (closing) {
        await closing;
        assertRetired?.();
        expect(joined).toBe(true);
      }
    }
    expect(await stop).toMatchObject({ ok: true, aborted: true, runIds: [runId] });
    if (withBackgroundWrites) {
      await annotate(JSON.stringify({ phase: "loaded-stop", replyMs }));
      await Promise.all(background);
    }
    if (fallbackMode) {
      expect(fallbackSourceChecks).toBeGreaterThan(0);
    }
    await annotate(
      JSON.stringify({ phase: "terminal-callback-count", runId, committedEvents, events }),
    );
    assertCommittedCancellation();
    if (mode === "fallback-read-once") {
      expect(secondPreviewRead).toBe(false);
    }
    const saved = await row();
    expect(saved).toMatchObject({ id: a, status: "killed", run: runId });
    if (mode === "preview-decode" || mode === "preview-cache") {
      expect(previewFaultArmed).toBe(true);
      if (mode === "preview-cache") {
        const hit = await observe(
          async (c) =>
            (await c.query(`SELECT is_called FROM ${schema}.preview_fault_probe`)).rows[0]
              ?.is_called,
        );
        expect(hit).toBe(true);
      }
      expect(await activity()).toBe(previousActivity);
      await annotate(
        JSON.stringify({ mode, previewFaultArmed, previousActivity, saved, committed }),
      );
    }
    if (trajectoryMode) {
      await trajectoryFlush;
      expect(trajectoryFlushed).toBe(true);
      if (fifoMode) {
        expect(commitOrder).toEqual(["trajectory", "terminal"]);
        await annotate(JSON.stringify({ phase: "trajectory-terminal-fifo", commitOrder }));
      }
      const trajectoryRows = await observe(
        async (c) =>
          (
            await c.query(
              `SELECT session_id, run_id, seq, event_json::jsonb AS event FROM ${schema}.trajectory_runtime_events WHERE session_id=$1 AND run_id=$2 AND event_json::jsonb->>'type'=$3 ORDER BY seq`,
              [a, runId, trajectoryEvent.type],
            )
          ).rows,
      );
      expect(trajectoryRows).toHaveLength(1);
      expect(trajectoryRows[0]).toMatchObject({
        session_id: a,
        run_id: runId,
        event: trajectoryEvent,
      });
      await annotate(
        JSON.stringify({
          phase: "trajectory-committed",
          trajectoryRows,
          trajectoryFlushed,
          waiter,
          holderPid,
        }),
      );
    }
    if (disjoint || mode === "trajectory") {
      expect(
        await observe(
          async (c) =>
            (
              await c.query(
                "SELECT pid FROM pg_stat_activity WHERE pid=$1 AND $2=ANY(pg_blocking_pids(pid))",
                [waiter, holderPid],
              )
            ).rowCount,
        ),
      ).toBe(1);

      suspension = (
        await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
          requestId: suspensionRequestId,
          drain: true,
          terminalPolicy: "preserve",
        })
      ).suspensionId;
      const during = await rpc<{ status: string; writeCustody: unknown[] }>(
        "gateway.suspend.status",
        {
          suspensionId: suspension,
          includeLifecycle: true,
        },
      );
      expect(during.status).not.toBe("ready");
      expect(during.writeCustody).toContainEqual({
        phase: "session-transcript",
        count: secondId ? 2 : 1,
      });
      await annotate(
        JSON.stringify({
          phase: "stop-before-release",
          runId,
          targetId: a,
          unrelatedId: b,
          saved,
          committed: [...committed],
          stopReplied: replied,
          publicAbortedAndProviderCancelled: true,
          providerStreamAtIssue: selectedStream.streamId,
          waiter,
          holderPid,
          drainStatus: during.status,
          writeCustodyCount: during.writeCustody.length,
        }),
      );
      await control.query("ROLLBACK");
      locked = false;
      if (secondId) {
        const second = await secondHolder;
        if (!isRecord(second) || typeof second.messageId !== "string") {
          throw new Error("Missing second message ID");
        }
        const stored = await observe(
          async (db) =>
            (
              await db.query<{ event_id: string }>(
                `SELECT event_id FROM ${schema}.transcript_event_identities WHERE session_id=$1 AND event_type='message' ORDER BY seq`,
                [secondId],
              )
            ).rows,
        );
        expect(stored.map((event) => event.event_id)).toEqual([secondSeed, second.messageId]);
      }
      const evidence = await readInjectedEvent(b, await holder);
      expect(evidence.readerPid).not.toBe(holderPid);
      await annotate(JSON.stringify({ phase: "held-inject-committed", ...evidence }));
    } else if (mode === "provider-and-append-attribution") {
      const receipt = await rpc<{ messageId: string }>("chat.inject", {
        sessionKey: other,
        message: "Synthetic attribution control.",
      });
      const evidence = await readInjectedEvent(b, receipt);
      await expect(readInjectedEvent(b, { messageId: randomUUID() })).rejects.toThrow(
        "Independent SQL row did not match",
      );
      await expect(readInjectedEvent(a, receipt)).rejects.toThrow(
        "Independent SQL row did not match",
      );
      await annotate(
        JSON.stringify({
          phase: "noncontended-attribution",
          runId,
          streamId: selectedStream.streamId,
          ...evidence,
        }),
      );
    }
    suspension ??= (
      await rpc<{ suspensionId: string }>("gateway.suspend.prepare", {
        requestId: suspensionRequestId,
        drain: true,
        terminalPolicy: "preserve",
      })
    ).suspensionId;
    await expect
      .poll(
        () => rpc("gateway.suspend.status", { suspensionId: suspension, includeLifecycle: true }),
        { timeout: 10_000 },
      )
      .toMatchObject({ status: "ready", writeCustody: [] });
    const drained = await row();
    expect(drained).toMatchObject({ id: a, status: "killed", run: runId });
    const finalTiming = await observe(
      async (c) =>
        (
          await c.query<{ startedAt: number; endedAt: number; runtimeMs: number }>(
            `SELECT (entry_json::jsonb->>'startedAt')::double precision AS "startedAt",
         (entry_json::jsonb->>'endedAt')::double precision AS "endedAt",
         (entry_json::jsonb->>'runtimeMs')::double precision AS "runtimeMs"
         FROM ${schema}.session_nodes WHERE session_key=$1 AND current_session_id=$2`,
            [target, a],
          )
        ).rows[0],
    );
    const lastApplied = committedEvents.at(-1)?.post;
    if (!lastApplied) {
      expect(mode).toBe("scoped-no-result");
      expect(noResultTiming).toBeDefined();
    }
    const expectedTiming = lastApplied ?? noResultTiming!;
    expect(finalTiming).toEqual({
      startedAt: expectedTiming.startedAt,
      endedAt: expectedTiming.endedAt,
      runtimeMs: expectedTiming.runtimeMs,
    });
    await annotate(
      JSON.stringify({ phase: "terminal-callback-count", runId, committedEvents, events }),
    );
    assertCommittedCancellation();
    await rpc("gateway.suspend.resume", { suspensionId: suspension });
    suspension = undefined;
    await annotate(
      JSON.stringify({
        mode,
        a,
        b,
        runId,
        holderPid,
        waiter,
        prior,
        saved,
        drained,
        events,
        committed,
      }),
    );
    stream.checkClosed();
    if (scheduled) {
      await waitForSessionMaintenance(maintenanceKey);
    }
    if (labelEdit) {
      await labelEdit;
      const stored = await control.query(
        `SELECT label FROM ${schema}.session_nodes WHERE session_key=$1`,
        [labelKey],
      );
      expect(stored.rows).toEqual([{ label: "independent edit" }]);
    }
    observedFinalState = true;
  },
);
