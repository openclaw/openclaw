import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assertSessionEntryCurrentAdmission } from "../../../config/sessions/session-entry-current-admission.js";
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
import {
  captureOpenClawStateReadContext,
  captureOpenClawStateWorkerContext,
} from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../../../state/openclaw-state-worker-store.js";
import {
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
import { readFullSubagentRuns } from "./subagent-registry-read-cache.js";
import {
  consumeFreshSubagentRegistryRows,
  publishSubagentRunsAfterAtomicStore,
  rememberRestoredSubagentRunNotification,
} from "./subagent-registry-state.js";
import {
  bindSubagentRunRecord,
  parseSubagentRegistryWriteReceipt,
} from "./subagent-registry.store.codec.js";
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
    owner.admission.databasePath === admission.databasePath ||
    owner.admission.identity.canonicalPath === admission.identity.canonicalPath ||
    (owner.admission.identity.key === admission.identity.key &&
      owner.admission.identity.birthtime === admission.identity.birthtime)
  );
}

function sourceQueue(admission: Admission): RegistrySourceQueue {
  const existing = [...sourceQueues].find((queue) => matchesSource(queue, admission));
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

/** Source custody is independent of the caller that authorized the mutation. */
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

/** Known native commit whose unreadable receipt still requires canonical restoration. */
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

/** Both native writers retain admission and known receipts through worker settlement. */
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
        // The broker drains native receipts before acknowledging the command.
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
    // Broker failure joins native settlement; a lost reply cannot revoke committed work.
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
    [...(planned.postimages ?? [])].map(
      ([runId, row]) =>
        [runId, row ? copySubagentRunRuntimeOwner(row, structuredClone(row)) : null] as const,
    ),
  );
  const values = [...postimages.values()].flatMap((row) => {
    if (!row) {
      return [];
    }
    const value = bindSubagentRunRecord(row);
    const previous = runs.get(row.runId);
    // Runtime-only reservations still publish, but need no identical durable write.
    // Prepared-only and compacted rows cannot prove equality with stored payloads.
    return previous &&
      !isSubagentRunPayloadEvicted(previous) &&
      isDeepStrictEqual(value, bindSubagentRunRecord(previous))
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
      // Runtime reservations are not encoded state; keep the admitted postimage intact.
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

/** Reserve all rows before waiting; overlapping operations plan in FIFO publication order. */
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
    for (const [id, row] of planned.postimages ?? []) {
      if (options.deleteOnly && row !== null) {
        throw new SubagentRegistryMutationRejectedError(
          "Deletion-only subagent mutations cannot write retained payloads",
        );
      }
      if (!pending.runIds.has(id) || (row && row.runId !== id)) {
        throw new SubagentRegistryMutationRejectedError(
          "Subagent mutation writes an unadmitted row",
        );
      }
      if (row) {
        bindSubagentRunRuntimeKey(row, runtimeKeyFor(rows.get(id), row));
      }
    }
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
    // The Gateway owns runtime writes; predecessor receipts supply current rows.
    // Outside writes require exclusive ownership while the Gateway is stopped.
    const committed: SubagentRunMutationReceipt<P["value"]> = options.commit
      ? await options.commit(planned, authority)
      : await commitRows(planned, context, authority, runs);
    try {
      authority.assertDatabase();
      const postimages = committed.postimages ?? new Map<string, SubagentRunRecord | null>();
      for (const [id, row] of postimages) {
        if (!pending.runIds.has(id) || (row && row.runId !== id)) {
          throw new SubagentRegistryCommitReceiptError("Registry receipt writes an unadmitted row");
        }
        if (row) {
          // Planned rows were bound before commit; receipt-only rows bind here.
          const plannedRow = planned.postimages?.get(id);
          const key = plannedRow
            ? getSubagentRunRuntimeKey(plannedRow)
            : runtimeKeyFor(rows.get(id), row);
          bindSubagentRunRuntimeKey(row, key);
        }
      }
      publishRows(runs, postimages, context, () => {
        published = true;
        for (const notice of committed.notices ?? []) {
          enqueueSessionStateNotice(notice);
        }
        options.onPublished?.(postimages, committed.value);
      });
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
    if (
      error instanceof SubagentRegistryCommitReceiptError ||
      (hasSqliteWorkerOutcomeUnknown(error) &&
        !(error instanceof SubagentRegistryWriteError && error.outcome === "committed"))
    ) {
      pending.uncertain =
        error instanceof SubagentRegistryWriteError
          ? error
          : new SubagentRegistryWriteError("unknown", error);
    }
    throw error;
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

export async function restoreSubagentRunsFromDisk(params: {
  runs: Map<string, SubagentRunRecord>;
  mergeOnly?: boolean;
  context?: OpenClawStateWorkerContext;
  assertCurrent?: () => void;
}) {
  const context = params.context ?? captureOpenClawStateWorkerContext();
  return withSubagentRegistryRestore(context, () =>
    consumeFreshSubagentRegistryRows(context, (restored) => {
      params.assertCurrent?.();
      if (!params.mergeOnly) {
        reconcileRetiredSubagentRegistryWrites(params.runs, restored);
        for (const runId of params.runs.keys()) {
          if (!restored.has(runId)) {
            params.runs.delete(runId);
          }
        }
      }
      let added = 0;
      for (const [runId, entry] of restored) {
        if (params.mergeOnly && params.runs.has(runId)) {
          continue;
        }
        retainSubagentRunRuntimeOwner(params.runs.get(runId), entry);
        const retained = compactSubagentRunForMemory(entry);
        params.runs.set(runId, retained);
        if (params.runs === subagentRuns && !getGatewayContextResolver(retained)?.()) {
          // Retained rows are history. Only a newly admitted live task may own completion.
          subagentRuns.retireCompletionAuthority(retained);
        }
        rememberRestoredSubagentRunNotification(entry);
        added += 1;
      }
      publishSubagentRunsAfterAtomicStore(params.runs, undefined, context.admission.databasePath)();
      return added;
    }),
  );
}

/** Canonical restore is exclusive with both accepted mutations and subsequent admissions. */
async function withSubagentRegistryRestore<T>(
  context: OpenClawStateWorkerContext,
  restore: () => Promise<T>,
): Promise<T> {
  const queue = sourceQueue(context.admission);
  const done = createDeferredCore();
  const previous = [...queue.tails.values(), ...(queue.restore ? [queue.restore] : [])];
  queue.restore = done.promise;
  try {
    await Promise.all(previous);
    assertSubagentRegistryWriteSourceCurrent(context);
    return await restore();
  } finally {
    if (queue.restore === done.promise) {
      queue.restore = undefined;
    }
    done.resolve();
    releaseSourceQueue(queue);
  }
}

/** A source close alone cannot clear an unknown commit; only a canonical read can. */
function reconcileRetiredSubagentRegistryWrites(
  runs: Map<string, SubagentRunRecord>,
  restored: ReadonlyMap<string, SubagentRunRecord>,
): void {
  const { admission } = captureOpenClawStateWorkerContext();
  for (const pending of pendingWrites) {
    if (!pending.uncertain || !matchesSource(pending, admission)) {
      continue;
    }
    const rekeys = (pending.rekeys ?? []).flatMap((attempted) => {
      const previous = runs.get(attempted.from);
      const accepted = restored.get(attempted.to);
      if (
        !previous ||
        !accepted ||
        restored.has(attempted.from) ||
        getSubagentRunRuntimeKey(previous) !== attempted.owner ||
        getSubagentRunIdentity(previous) !== attempted.sourceIdentity ||
        getSubagentRunIdentity(accepted) !== attempted.destinationIdentity ||
        !isQueuedSubagentRunRekey(previous, accepted)
      ) {
        return [];
      }
      bindSubagentRunRuntimeKey(accepted, attempted.owner);
      return [{ previous, accepted }];
    });
    for (const id of pending.runIds) {
      const row = restored.get(id);
      if (row) {
        retainSubagentRunRuntimeOwner(runs.get(id), row);
        runs.set(id, compactSubagentRunForMemory(row));
      } else {
        runs.delete(id);
      }
    }
    for (const { previous, accepted } of rekeys) {
      subagentRuns.publishQueuedSubagentRunRekey(previous, accepted);
    }
    pendingWrites.delete(pending);
  }
}
