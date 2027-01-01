import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assertSessionEntryCurrentAdmission } from "../../../config/sessions/session-entry-current-admission.js";
import { throwCollectedErrors } from "../../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  SqliteWorkerError,
  hasSqliteWorkerOutcomeUnknown,
} from "../../../infra/sqlite-worker-contract.js";
import {
  createSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationAdmission,
} from "../../../infra/sqlite-worker-operation-admission.js";
import { createSqliteWorkerTransferCollector } from "../../../infra/sqlite-worker-transfer.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-context-binding.js";
import type { SessionStateNotice } from "../../../sessions/session-state-events.kernel.js";
import { enqueueSessionStateNotice } from "../../../sessions/session-state-notices.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { notifyListeners } from "../../../shared/listeners.js";
import {
  captureOpenClawStateReadContext,
  captureOpenClawStateWorkerContext,
} from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../../../state/openclaw-state-worker-store.js";
import {
  bindImmutableSubagentRun,
  compactSubagentRunForMemory,
  immutableSubagentRun,
  restoreSubagentRunPayload,
  subagentRuns,
} from "./subagent-registry-memory.js";
import type { SubagentRunMutation } from "./subagent-registry-mutation.types.js";
import type {
  PendingRegistryWrite,
  RegistrySourceQueue,
  SubagentRegistryWriteAuthority,
  SubagentRegistryWriteFailure,
  SubagentRegistryWorkerWrite,
  SubagentRunMutationOptions,
} from "./subagent-registry-persistence.types.js";
import {
  prepareSubagentRegistryReadback,
  requestSubagentRegistryReadback,
} from "./subagent-registry-publication.js";
import { readFullSubagentRuns } from "./subagent-registry-read-cache.js";
import {
  consumeFreshSubagentRegistryRows,
  publishSubagentRunsAfterAtomicStore,
  rememberRestoredSubagentRunNotification,
} from "./subagent-registry-state.js";
import { parseSubagentRegistryWriteReceipt } from "./subagent-registry.store.codec.js";
import type { SubagentRegistryWrite } from "./subagent-registry.store.types.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  bindSubagentRunRuntimeKey,
  copySubagentRunRuntimeOwner,
  getSubagentRunRuntimeKey,
  getSubagentRunIdentity,
  isQueuedSubagentRunRekey,
  isSameSubagentRun,
  isSameSubagentRunOwner,
  retainSubagentRunRuntimeOwner,
} from "./subagent-run-generation.js";
import { isSubagentRunPayloadEvicted } from "./subagent-run-payload-facts.js";

type Admission = OpenClawStateWorkerContext["admission"];
const pendingWrites = new Set<PendingRegistryWrite>();
const sourceQueues = new Set<RegistrySourceQueue>();

function matchesSource(owner: { admission: Admission }, admission: Admission): boolean {
  return (
    owner.admission.identity.key === admission.identity.key &&
    owner.admission.identity.birthtime === admission.identity.birthtime
  );
}

function sharesSourceQueue(owner: { admission: Admission }, admission: Admission): boolean {
  return (
    owner.admission.databasePath === admission.databasePath ||
    owner.admission.identity.canonicalPath === admission.identity.canonicalPath ||
    matchesSource(owner, admission)
  );
}

function sourceQueue(admission: Admission): RegistrySourceQueue {
  const existing = [...sourceQueues].find((queue) => sharesSourceQueue(queue, admission));
  if (existing) {
    return existing;
  }
  const queue: RegistrySourceQueue = { admission, tails: new Map() };
  sourceQueues.add(queue);
  return queue;
}

function releaseSourceQueue(queue: RegistrySourceQueue): void {
  if (!queue.restore && queue.tails.size === 0) {
    sourceQueues.delete(queue);
  }
}

export function assertSubagentRegistryWriteSourceCurrent(
  context: OpenClawStateWorkerContext,
): void {
  context.maintenanceScope?.assertAdmission();
  context.admission.assertCurrent();
  if (captureOpenClawStateReadContext().admission.identity.key !== context.admission.identity.key) {
    throw new Error("Queued registry write lost its original database");
  }
}

export function assertSubagentRegistryWriteOutcomeKnown(
  runIds: readonly string[] | undefined,
  admission: Admission,
): void {
  for (const pending of pendingWrites) {
    if (
      pending.uncertain &&
      matchesSource(pending, admission) &&
      (runIds === undefined || runIds.some((runId) => pending.runIds.has(runId)))
    ) {
      throw pending.uncertain;
    }
  }
}

export function waitForPendingSubagentKillClaim(
  entry: SubagentRunRecord,
  admission: Admission,
): Promise<void> | undefined {
  assertSubagentRegistryWriteOutcomeKnown([entry.runId], admission);
  const claims = [...pendingWrites].filter(
    ({ killClaim, ...pending }) =>
      isSameSubagentRunOwner(killClaim, entry) && matchesSource(pending, admission),
  );
  return claims.length
    ? Promise.all(claims.map((claim) => claim.settled.promise)).then(() => {
        assertSubagentRegistryWriteOutcomeKnown([entry.runId], admission);
      })
    : undefined;
}

export class SubagentRegistryMutationRejectedError extends Error {
  override name = "SubagentRegistryMutationRejectedError";
}

export class SubagentRegistryWriteError extends Error {
  readback?: Promise<void>;

  constructor(
    readonly outcome: SubagentRegistryWriteFailure["outcome"],
    cause: unknown,
    readonly publication?: SubagentRegistryWriteFailure["publication"],
  ) {
    let failure = cause;
    if (outcome === "unknown" && !hasSqliteWorkerOutcomeUnknown(cause)) {
      const unknown = new SqliteWorkerError(
        "Queued subagent registry write has an unknown outcome",
        "outcome-unknown",
      );
      unknown.cause = cause;
      failure = unknown;
    }
    super(`Queued subagent registry persistence failed: ${formatErrorMessage(cause)}`, {
      cause: failure,
    });
    this.name = "SubagentRegistryWriteError";
  }
}

export class SubagentRegistryCommitReceiptError extends SubagentRegistryWriteError {
  constructor(cause: unknown) {
    const unreadable = new SqliteWorkerError(
      "Committed registry receipt is unreadable",
      "outcome-unknown",
    );
    unreadable.cause = cause;
    super("committed", unreadable);
    this.name = "SubagentRegistryCommitReceiptError";
  }
}

export function isSubagentRegistryReadbackPending(
  error: unknown,
): error is SubagentRegistryWriteError {
  return (
    error instanceof SubagentRegistryWriteError &&
    (error.outcome === "unknown" ||
      error instanceof SubagentRegistryCommitReceiptError ||
      (error.outcome === "committed" && error.publication === "superseded"))
  );
}

function publishRows(
  runs: Map<string, SubagentRunRecord>,
  postimages: ReadonlyMap<string, SubagentRunRecord | null>,
  context: OpenClawStateWorkerContext,
  afterInstall?: () => void,
): void {
  for (const [runId, next] of postimages) {
    if (next) {
      retainSubagentRunRuntimeOwner(runs.get(runId), next);
      runs.set(runId, compactSubagentRunForMemory(next));
    } else {
      runs.delete(runId);
    }
  }
  const failures: unknown[] = [];
  try {
    afterInstall?.();
  } catch (error) {
    failures.push(error);
  }
  try {
    if (postimages.size) {
      assertSubagentRegistryWriteSourceCurrent(context);
      publishSubagentRunsAfterAtomicStore(
        runs,
        [...postimages.keys()],
        context.admission.databasePath,
      )();
    }
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "Subagent registry acknowledgement settlement failed", {
      cause: failures[0],
    });
  }
}

type SubagentRunMutationReceipt<T> = SubagentRunMutation<T> & {
  notices?: readonly SessionStateNotice[];
};

export async function runSubagentRegistryWorkerWrite<T>(
  context: OpenClawStateWorkerContext,
  prepare: () => SubagentRegistryWorkerWrite<T>,
): Promise<T> {
  const write = prepare();
  let acknowledged = false;
  let commitGranted = false;
  let admission: SqliteWorkerOperationAdmission | undefined;
  let transfer: ReturnType<typeof createSqliteWorkerTransferCollector> | undefined;
  let candidate: T | undefined;
  const decodeCommitted = (facts: unknown): T => {
    if (write.kind === "registry") {
      return write.decode(facts);
    }
    if (!transfer) {
      return write.decodeCommitted(facts);
    }
    if (
      !commitGranted ||
      !transfer.completed ||
      candidate === undefined ||
      !isRecord(facts) ||
      facts.kind !== "requester-completion" ||
      facts.writeId !== write.writeId ||
      facts.transferId !== transfer.id
    ) {
      throw new Error("Requester completion has no matching native transfer receipt");
    }
    return candidate;
  };
  try {
    return await runOpenClawStateWorkerOperation(
      context,
      async (scope) => {
        if (write.kind === "registry") {
          await write.execute(scope);
        } else {
          const reply = await write.execute(scope);
          if (!transfer && reply !== undefined) {
            return reply;
          }
        }
        if (!admission?.committed) {
          throw new SqliteWorkerError(
            "Registry committed receipt is unavailable",
            "outcome-unknown",
          );
        }
        const result = decodeCommitted(admission.committed.facts);
        acknowledged = true;
        return result;
      },
      {
        assertCurrent: write.assertCurrent,
        createAdmission: () => {
          let phase: "waiting" | "transaction" | "commit" = "waiting";
          const authorityName =
            write.kind === "registry" ? "Queued registry write" : "Subagent completion write";
          admission = createSqliteWorkerOperationAdmission((request, grant) => {
            const outerFacts = request.facts;
            const facts =
              write.kind === "registry" &&
              isRecord(outerFacts) &&
              outerFacts.kind === "session-entry-current"
                ? outerFacts.domainFacts
                : outerFacts;
            if (
              write.kind === "registry" &&
              isRecord(facts) &&
              facts.writeId === write.writeId &&
              typeof facts.eventIndex === "number"
            ) {
              const event = write.terminalEvents?.[facts.eventIndex];
              if (!event || phase !== "transaction" || request.stage !== "commit") {
                throw new Error("Subagent terminal event admission requested out of order");
              }
              write.assertCurrent();
              assertSessionEntryCurrentAdmission(request, event.sessionEntryCurrent);
              if (!grant()) {
                throw new Error("Subagent terminal event admission expired");
              }
              return;
            }
            if (
              write.kind === "requester" &&
              phase === "transaction" &&
              (request.stage === "transaction" || request.stage === "commit") &&
              isRecord(facts) &&
              facts.kind === "requester-completion" &&
              facts.writeId === write.writeId
            ) {
              transfer ??= createSqliteWorkerTransferCollector("requester-completion", (value) => {
                if (candidate !== undefined) {
                  throw new Error("Requester completion transferred multiple receipts");
                }
                candidate = write.decodeCommitted(value, true);
              });
              transfer.accept(facts.transfer);
              if (
                transfer.completed !== (request.stage === "commit") ||
                (transfer.completed && candidate === undefined)
              ) {
                throw new Error("Requester completion transfer did not finish at commit");
              }
            } else if (
              transfer ||
              facts !== write.writeId ||
              !(
                (phase === "waiting" && request.stage === "transaction") ||
                (phase === "transaction" && request.stage === "commit")
              )
            ) {
              throw new Error(`${authorityName} authority requested out of order`);
            }
            write.assertCurrent();
            if (!grant()) {
              throw new Error(`${authorityName} authority expired`);
            }
            phase = request.stage === "transaction" ? "transaction" : "commit";
            commitGranted = phase === "commit";
          });
          return {
            admission,
            nativeLocations: [
              context.admission.databasePath,
              context.admission.identity.canonicalPath,
            ],
          };
        },
      },
    );
  } catch (error) {
    if (admission?.committed) {
      try {
        return decodeCommitted(admission.committed.facts);
      } catch (receiptError) {
        throw new SubagentRegistryCommitReceiptError(receiptError);
      }
    }
    if (error instanceof SubagentRegistryWriteError) {
      throw error;
    }
    throw new SubagentRegistryWriteError(
      write.kind === "registry" && acknowledged
        ? "committed"
        : commitGranted || hasSqliteWorkerOutcomeUnknown(error)
          ? "unknown"
          : "not-committed",
      error,
    );
  }
}

async function commitRows<T>(
  planned: SubagentRunMutation<T>,
  context: OpenClawStateWorkerContext,
  authority: SubagentRegistryWriteAuthority,
  runs: ReadonlyMap<string, SubagentRunRecord>,
): Promise<SubagentRunMutationReceipt<T>> {
  const postimages = new Map(
    [...(planned.postimages ?? [])].map(([runId, row]) => {
      const captured = row && { ...row };
      const previous = runs.get(runId);
      if (captured) {
        for (const [key, value] of Object.entries(captured)) {
          if (
            value &&
            typeof value === "object" &&
            (!previous || value !== Reflect.get(previous, key))
          ) {
            Reflect.set(captured, key, structuredClone(value));
          }
        }
      }
      return [runId, row && captured ? copySubagentRunRuntimeOwner(row, captured) : null] as const;
    }),
  );
  const values = [...postimages.values()].flatMap((row) => {
    if (!row) {
      return [];
    }
    const value = bindImmutableSubagentRun(row);
    const previous = runs.get(row.runId);
    return previous &&
      !isSubagentRunPayloadEvicted(previous) &&
      isDeepStrictEqual(value, bindImmutableSubagentRun(previous))
      ? []
      : [value];
  });
  const write: SubagentRegistryWrite = {
    writeId: randomUUID(),
    values,
    deleteRunIds: [...postimages].flatMap(([id, row]) => (row ? [] : [id])),
    removalReason: planned.removalReason,
    terminalRows: planned.terminalRows,
    terminalEvents: planned.terminalEvents?.map(({ input }) => structuredClone(input)),
  };
  if (!values.length && !write.deleteRunIds.length && !write.terminalEvents?.length) {
    authority.assertCurrent();
    return { value: planned.value, postimages };
  }
  return runSubagentRegistryWorkerWrite(context, () => {
    const decode = (value: unknown): SubagentRunMutationReceipt<T> => {
      const receipt = parseSubagentRegistryWriteReceipt(value, write);
      return {
        value: planned.value,
        postimages,
        notices: receipt.notices,
      };
    };
    return {
      kind: "registry",
      writeId: write.writeId,
      assertCurrent: authority.assertCurrent,
      execute: (scope) => scope.execute({ type: "subagents.persistChanges", input: write }),
      decode,
      terminalEvents: planned.terminalEvents,
    };
  });
}

export function createSubagentRetirementBatch(context: OpenClawStateWorkerContext) {
  return {
    context,
    commit: createBatchedCommit(context, "retirement"),
    commitKillIntent: createBatchedCommit(context, "kill-intent"),
  };
}

function createBatchedCommit(
  context: OpenClawStateWorkerContext,
  kind: "retirement" | "kill-intent",
) {
  const start = () => {
    const postimages = new Map<string, SubagentRunRecord>();
    const guards = new Map<string, () => void>();
    const failures = new Map<string, unknown>();
    const assertCurrent = () => {
      for (const [runId, guard] of guards) {
        try {
          guard();
        } catch (error) {
          failures.set(runId, error);
        }
      }
      if (failures.size) {
        throwCollectedErrors([...failures.values()], "Subagent retirement guards failed");
      }
    };
    const committed = Promise.resolve().then(() => {
      pending = undefined;
      return commitRows(
        { value: undefined, postimages },
        context,
        {
          assertDatabase: () => assertSubagentRegistryWriteSourceCurrent(context),
          assertCurrent,
        },
        subagentRuns,
      );
    });
    return { postimages, guards, failures, committed };
  };
  let pending: ReturnType<typeof start> | undefined;
  return async function commit<T>(
    this: void,
    planned: SubagentRunMutation<T>,
    authority: SubagentRegistryWriteAuthority,
  ) {
    const row = planned.postimages?.values().next().value;
    if (
      !row ||
      planned.postimages?.size !== 1 ||
      planned.terminalEvents ||
      planned.terminalRows ||
      planned.rekeys
    ) {
      return commitRows(planned, context, authority, subagentRuns);
    }
    let receipt: SubagentRunMutationReceipt<undefined>;
    for (;;) {
      const batch = (pending ??= start());
      batch.guards.set(row.runId, authority.assertCurrent);
      batch.postimages.set(row.runId, row);
      try {
        receipt = await batch.committed;
        break;
      } catch (error) {
        if (!(error instanceof SubagentRegistryWriteError) || error.outcome !== "not-committed") {
          throw error;
        }
        if (!batch.failures.size) {
          if (kind === "kill-intent" && batch.postimages.size > 1) {
            authority.assertCurrent();
            return commitRows(planned, context, authority, subagentRuns);
          }
          throw error;
        }
        if (batch.failures.has(row.runId)) {
          throw new SubagentRegistryWriteError("not-committed", batch.failures.get(row.runId));
        }
      }
    }
    const committed = receipt.postimages?.get(row.runId);
    if (!committed) {
      throw new SubagentRegistryCommitReceiptError(new Error("Missing retirement row"));
    }
    return {
      value: planned.value,
      postimages: new Map([[row.runId, committed]]),
    };
  };
}

export type SubagentRetirementBatch = ReturnType<typeof createSubagentRetirementBatch>;

export async function mutateSubagentRuns<P extends SubagentRunMutation<unknown>>(
  selectedRunIds: readonly string[],
  plan: (rows: ReadonlyMap<string, SubagentRunRecord>) => P,
  options: SubagentRunMutationOptions<P> = {},
): Promise<P["value"]> {
  const context = options.context ?? captureOpenClawStateWorkerContext();
  const runs = options.runs ?? subagentRuns;
  const runtimeKeyFor = (current: SubagentRunRecord | undefined, row: SubagentRunRecord) =>
    current && isSameSubagentRun(current, row)
      ? getSubagentRunRuntimeKey(current)
      : getSubagentRunRuntimeKey(row);
  const runIds = [...new Set(selectedRunIds.map((id) => id.trim()).filter(Boolean))].toSorted();
  assertSubagentRegistryWriteOutcomeKnown(runIds, context.admission);
  const queue = sourceQueue(context.admission);
  const pending: PendingRegistryWrite = {
    runIds: new Set(runIds),
    admission: context.admission,
    settled: createDeferredCore(),
    killClaim: options.pendingKillClaim,
    onReconciled: options.onReconciled,
  };
  const predecessors = new Set<Promise<void>>(queue.restore ? [queue.restore] : []);
  for (const runId of runIds) {
    const previous = queue.tails.get(runId);
    if (previous) {
      predecessors.add(previous);
    }
    queue.tails.set(runId, pending.settled.promise);
  }
  pendingWrites.add(pending);
  const authority: SubagentRegistryWriteAuthority = {
    assertDatabase: () => assertSubagentRegistryWriteSourceCurrent(context),
    assertCurrent: () => {
      assertSubagentRegistryWriteSourceCurrent(context);
      assertSubagentRegistryWriteOutcomeKnown(runIds, context.admission);
      options.assertCurrent?.();
    },
  };
  let published = false;
  try {
    await Promise.all(predecessors);
    authority.assertCurrent();
    const rows = new Map<string, SubagentRunRecord>();
    const preparedRows = options.preparedRows?.();
    for (const runId of runIds) {
      const entry = runs.get(runId) ?? preparedRows?.get(runId);
      if (entry) {
        rows.set(runId, immutableSubagentRun(entry));
      }
    }
    const evictedIds = [...rows.values()]
      .filter(isSubagentRunPayloadEvicted)
      .map((row) => row.runId);
    if (evictedIds.length && !options.deleteOnly) {
      const payloads = await readFullSubagentRuns(
        context,
        { kind: "ids", runIds: evictedIds },
        { current: true },
      );
      authority.assertCurrent();
      for (const runId of evictedIds) {
        const payload = payloads.get(runId);
        if (!payload) {
          throw new SubagentRegistryMutationRejectedError(
            "Retained subagent payload is unavailable",
          );
        }
        rows.set(runId, restoreSubagentRunPayload(rows.get(runId)!, payload));
      }
    }
    const planned = plan(rows);
    if (isPromiseLike(planned)) {
      void Promise.resolve(planned).catch(() => {});
      throw new Error("Subagent mutation plans must remain synchronous");
    }
    const bindPostimages = (
      postimages: SubagentRunMutation<unknown>["postimages"],
      receipt = false,
    ) => {
      for (const [id, row] of postimages ?? []) {
        if (!receipt && options.deleteOnly && row !== null) {
          throw new SubagentRegistryMutationRejectedError(
            "Deletion-only subagent mutations cannot write retained payloads",
          );
        }
        if (!pending.runIds.has(id) || (row && row.runId !== id)) {
          const InvalidRow = receipt
            ? SubagentRegistryCommitReceiptError
            : SubagentRegistryMutationRejectedError;
          throw new InvalidRow(
            `${receipt ? "Registry receipt" : "Subagent mutation"} writes an unadmitted row`,
          );
        }
        if (row) {
          const plannedRow = receipt ? planned.postimages?.get(id) : undefined;
          bindSubagentRunRuntimeKey(
            row,
            plannedRow ? getSubagentRunRuntimeKey(plannedRow) : runtimeKeyFor(rows.get(id), row),
          );
        }
      }
    };
    bindPostimages(planned.postimages);
    pending.rekeys = [...(planned.rekeys ?? [])].map(([from, to]) => {
      const source = rows.get(from);
      const destination = planned.postimages?.get(to);
      if (
        !source ||
        !destination ||
        rows.has(to) ||
        planned.postimages?.get(from) !== null ||
        !pending.runIds.has(to) ||
        !isQueuedSubagentRunRekey(source, destination) ||
        getSubagentRunRuntimeKey(source) !== getSubagentRunRuntimeKey(destination)
      ) {
        throw new SubagentRegistryMutationRejectedError(
          "Queued subagent rekey does not retain its admitted execution",
        );
      }
      return {
        from,
        to,
        owner: getSubagentRunRuntimeKey(source),
        sourceIdentity: getSubagentRunIdentity(source),
        destinationIdentity: getSubagentRunIdentity(destination),
      };
    });
    if (!options.commit && !planned.postimages?.size && !planned.terminalEvents?.length) {
      return planned.value;
    }
    const committed: SubagentRunMutationReceipt<P["value"]> = options.commit
      ? await options.commit(planned, authority)
      : await commitRows(planned, context, authority, runs);
    try {
      authority.assertDatabase();
      const postimages = committed.postimages ?? new Map<string, SubagentRunRecord | null>();
      bindPostimages(postimages, true);
      const failures: unknown[] = [];
      try {
        options.onCommitted?.(committed.value);
      } catch (error) {
        failures.push(error);
      }
      // A failed cancellation callback does not undo the durable registry write.
      try {
        authority.assertDatabase();
        publishRows(runs, postimages, context, () => {
          published = true;
          for (const notice of committed.notices ?? []) {
            enqueueSessionStateNotice(notice);
          }
          options.onPublished?.(postimages, committed.value);
        });
      } catch (error) {
        failures.push(error);
      }
      throwCollectedErrors(failures, "Subagent registry commit publication failed");
      return committed.value;
    } catch (error) {
      if (error instanceof SubagentRegistryCommitReceiptError) {
        throw error;
      }
      throw new SubagentRegistryWriteError(
        "committed",
        error,
        published ? "published" : "superseded",
      );
    }
  } catch (error) {
    const failure =
      !(error instanceof SubagentRegistryWriteError) && hasSqliteWorkerOutcomeUnknown(error)
        ? new SubagentRegistryWriteError("unknown", error)
        : error;
    if (isSubagentRegistryReadbackPending(failure)) {
      pending.uncertain = failure;
      if (!failure.readback) {
        const readback = createDeferredCore();
        failure.readback = readback.promise;
        pending.finishReadback = readback.resolve;
      }
      try {
        options.onUncertain?.();
      } finally {
        if (runs === subagentRuns) {
          requestSubagentRegistryReadback();
        }
      }
    }
    throw failure;
  } finally {
    pending.settled.resolve();
    for (const runId of runIds) {
      if (queue.tails.get(runId) === pending.settled.promise) {
        queue.tails.delete(runId);
      }
    }
    if (!pending.uncertain) {
      pendingWrites.delete(pending);
    }
    releaseSourceQueue(queue);
  }
}

export function restoreUncertainSubagentWrites(
  runs: Map<string, SubagentRunRecord>,
  runReadback?: (readback: () => Promise<number>) => Promise<number>,
) {
  for (const pending of pendingWrites) {
    if (pending.uncertain) {
      const context = captureOpenClawStateWorkerContext();
      if (matchesSource(pending, context.admission)) {
        const selected = [...pendingWrites].filter(
          (write) => write.uncertain && matchesSource(write, context.admission),
        );
        const runIds = [...new Set(selected.flatMap((write) => [...write.runIds]))];
        // Unlike startup restore, readback must preserve live completion custody outside the write.
        const readback = () =>
          withSubagentRegistryRestore(
            context,
            async () => {
              const outstanding = selected.filter((write) => pendingWrites.has(write));
              if (outstanding.length === 0) {
                return 0;
              }
              const restored = await readFullSubagentRuns(
                context,
                { kind: "ids", runIds },
                { current: true },
              );
              assertSubagentRegistryWriteSourceCurrent(context);
              const { publish } = installRestoredSubagentRegistryRows(runs, restored, context, {
                runIds,
                pending: outstanding,
              });
              publish();
              return restored.size;
            },
            runIds,
          );
        return runReadback ? runReadback(readback) : readback();
      }
    }
  }
  return undefined;
}

export async function restoreSubagentRunsFromDisk(params: {
  runs: Map<string, SubagentRunRecord>;
  mergeOnly?: boolean;
  context?: OpenClawStateWorkerContext;
  assertCurrent?: () => void;
}) {
  const context = params.context ?? captureOpenClawStateWorkerContext();
  const mode = params.mergeOnly ? "resident" : "full";
  return withSubagentRegistryRestore(context, () =>
    consumeFreshSubagentRegistryRows(context, mode, (restored) => {
      params.assertCurrent?.();
      const { added, publish } = installRestoredSubagentRegistryRows(
        params.runs,
        restored,
        context,
        { mergeOnly: params.mergeOnly },
      );
      publish();
      return added;
    }),
  );
}

async function withSubagentRegistryRestore<T>(
  context: OpenClawStateWorkerContext,
  restore: () => Promise<T>,
  runIds?: readonly string[],
): Promise<T> {
  const queue = sourceQueue(context.admission);
  const done = createDeferredCore();
  const previous = new Set(queue.restore ? [queue.restore] : []);
  if (runIds) {
    for (const id of runIds) {
      const predecessor = queue.tails.get(id);
      if (predecessor) {
        previous.add(predecessor);
      }
      queue.tails.set(id, done.promise);
    }
  } else {
    for (const predecessor of queue.tails.values()) {
      previous.add(predecessor);
    }
    queue.restore = done.promise;
  }
  try {
    await Promise.all(previous);
    assertSubagentRegistryWriteSourceCurrent(context);
    return await restore();
  } finally {
    if (runIds) {
      for (const id of runIds) {
        if (queue.tails.get(id) === done.promise) {
          queue.tails.delete(id);
        }
      }
    } else if (queue.restore === done.promise) {
      queue.restore = undefined;
    }
    done.resolve();
    releaseSourceQueue(queue);
  }
}

function installRestoredSubagentRegistryRows(
  runs: Map<string, SubagentRunRecord>,
  restored: ReadonlyMap<string, SubagentRunRecord>,
  context: OpenClawStateWorkerContext,
  options: {
    runIds?: readonly string[];
    mergeOnly?: boolean;
    pending?: Iterable<PendingRegistryWrite>;
  } = {},
): { added: number; publish: () => void } {
  const full = options.runIds === undefined;
  const runIds = [...new Set(options.runIds ?? [...runs.keys(), ...restored.keys()])].filter(
    (runId) => !options.mergeOnly || !runs.has(runId),
  );
  const selectedIds = new Set(runIds);
  const pending = options.mergeOnly
    ? []
    : [...(options.pending ?? pendingWrites)].filter(
        (write) =>
          write.uncertain &&
          matchesSource(write, context.admission) &&
          (full || [...write.runIds].some((id) => selectedIds.has(id))),
      );
  const previous = new Map(
    runIds.flatMap((id) => {
      const entry = runs.get(id);
      return entry ? [[id, entry] as const] : [];
    }),
  );
  const rekeys = pending.flatMap((write) =>
    (write.rekeys ?? []).flatMap((attempted) => {
      const source = previous.get(attempted.from);
      const accepted = restored.get(attempted.to);
      if (
        !source ||
        !accepted ||
        restored.has(attempted.from) ||
        getSubagentRunRuntimeKey(source) !== attempted.owner ||
        getSubagentRunIdentity(source) !== attempted.sourceIdentity ||
        getSubagentRunIdentity(accepted) !== attempted.destinationIdentity ||
        !isQueuedSubagentRunRekey(source, accepted)
      ) {
        return [];
      }
      bindSubagentRunRuntimeKey(accepted, attempted.owner);
      return [{ previous: source, accepted }];
    }),
  );
  const repairs = runs === subagentRuns ? prepareSubagentRegistryReadback(runIds) : [];
  let added = 0;
  for (const id of runIds) {
    const row = restored.get(id);
    if (row) {
      retainSubagentRunRuntimeOwner(previous.get(id), row);
      runs.set(id, compactSubagentRunForMemory(row));
      added += 1;
    } else {
      runs.delete(id);
    }
  }
  // Transfer a verified execution before applying cold recovery to the installed rows.
  for (const { previous: source, accepted } of rekeys) {
    subagentRuns.publishQueuedSubagentRunRekey(source, accepted);
  }
  for (const id of runIds) {
    const entry = runs.get(id);
    if (!entry) {
      continue;
    }
    const retainedOwner =
      isSameSubagentRunOwner(previous.get(id), entry) ||
      rekeys.some(({ accepted }) => isSameSubagentRunOwner(accepted, entry));
    if (
      runs === subagentRuns &&
      (full || !retainedOwner) &&
      !getGatewayContextResolver(entry)?.()
    ) {
      subagentRuns.retireCompletionAuthority(entry);
    }
    if (full) {
      rememberRestoredSubagentRunNotification(entry);
    }
  }
  return {
    added,
    publish: () => {
      const callbacks = [...repairs];
      for (const write of pending) {
        const onReconciled = write.onReconciled;
        write.onReconciled = undefined;
        if (onReconciled) {
          callbacks.push(() => onReconciled(restored, context));
        }
      }
      const failures: unknown[] = [];
      notifyListeners(callbacks, undefined, (error) => failures.push(error));
      throwCollectedErrors(failures, "Subagent registry readback publication failed");
      const notify = publishSubagentRunsAfterAtomicStore(
        runs,
        full ? undefined : runIds,
        context.admission.databasePath,
      );
      for (const write of pending) {
        pendingWrites.delete(write);
        write.finishReadback?.();
      }
      notify();
    },
  };
}
