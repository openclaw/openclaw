import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  registerTurnObjectOwner,
  settleTurnObjectOwner,
} from "../../../infra/turn-object-census.js";
import { prepareGatewayContextBindingOwner } from "../../../plugins/runtime/gateway-context-binding-owner.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  isCompletionReportInputProvenance,
  type InputProvenance,
} from "../../../sessions/input-provenance.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { retireAcceptedSessionSpawnCompletionForRun } from "../../accepted-session-spawn.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { transferFollowupCohort } from "../completion/session-followup-cohort.js";
import {
  matchesSubagentChildSessionOwner,
  resolveRecordedRequester,
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import {
  isSubagentCancellationNotice,
  runWithSubagentCompletionBatchAuthority,
  hasSameCompletionRequester,
  selectCompletionAuthorityBatch,
  assertRequiredCompletionCustody,
} from "./subagent-completion-batch-authority.js";
import {
  isTerminalDiscardedSubagentRun,
  projectSubagentRunForSessionList,
} from "./subagent-delivery-state.js";
import {
  bindSubagentExecRequestOwners,
  readSubagentExecRequestOwners,
} from "./subagent-exec-request-ownership.js";
import { SubagentRunIndex } from "./subagent-registry-memory-index.js";
import type { SubagentCompletionCustody } from "./subagent-registry-memory.types.js";
import {
  publishSubagentRunChanges,
  subscribeSubagentRunChanges,
} from "./subagent-registry-publication.js";
import type { SubagentRunReadRecord } from "./subagent-registry-read.types.js";
import {
  needsSubagentActivation,
  subagentSweepAt,
  SubagentRunWorkIndex,
} from "./subagent-registry-work-index.js";
import { bindSubagentRunRecord } from "./subagent-registry.store.codec.js";
import type { SubagentRunSqliteRow } from "./subagent-registry.store.row.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  getSubagentRunRuntimeKey,
  copySubagentRunRuntimeOwner,
  retainSubagentRunRuntimeOwner,
  isQueuedSubagentRunRekey,
  isSameSubagentRunOwner,
  latestSubagentRun,
  compareSubagentRunGeneration,
} from "./subagent-run-generation.js";
import {
  isSubagentRunPayloadEvicted,
  recordSubagentRunPayloadEviction,
} from "./subagent-run-payload-facts.js";
import { SubagentSessionReadLookup } from "./subagent-session-read-scope.js";

function freezeValue(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) {
    return;
  }
  for (const child of Object.values(value)) {
    freezeValue(child);
  }
  Object.freeze(value);
}

const immutableRunFacts = new WeakMap<
  SubagentRunReadRecord,
  {
    sessionList?: SubagentRunReadRecord;
    childAuthority?: ReturnType<typeof resolveSubagentChildAuthority>;
    childAgentId: string | undefined;
    binding?: WeakRef<SubagentRunSqliteRow>;
  }
>();
export function compactSubagentRunForMemory(entry: SubagentRunRecord): SubagentRunRecord {
  if (
    isSubagentRunPayloadEvicted(entry) ||
    needsSubagentActivation(entry) ||
    entry.delivery?.status === "pending" ||
    entry.delivery?.status === "in_progress" ||
    entry.delivery?.status === "suspended"
  ) {
    return immutableSubagentRun(entry);
  }
  const compact = copySubagentRunRuntimeOwner(entry, {
    ...entry,
    task: Buffer.from(truncateUtf16Safe(entry.task, 160), "utf16le").toString("utf16le"),
    ...(entry.completion ? { completion: { ...entry.completion } } : {}),
    ...(entry.delivery ? { delivery: { ...entry.delivery } } : {}),
  });
  if (compact.completion) {
    delete compact.completion.resultText;
    delete compact.completion.fallbackResultText;
    delete compact.completion.terminalReply;
  }
  if (compact.delivery) {
    delete compact.delivery.payload;
  }
  bindGatewayContextResolver(compact, getGatewayContextResolver(entry));
  recordSubagentRunPayloadEviction(compact, entry);
  return immutableSubagentRun(compact);
}

export function restoreSubagentRunPayload(
  resident: SubagentRunRecord,
  full: SubagentRunRecord,
): SubagentRunRecord {
  if (!isSubagentRunPayloadEvicted(resident)) {
    return immutableSubagentRun(resident);
  }
  const restored = copySubagentRunRuntimeOwner(resident, {
    ...resident,
    task: full.task,
    ...(resident.delivery
      ? { delivery: { ...resident.delivery, payload: full.delivery?.payload } }
      : {}),
    ...(resident.completion
      ? {
          completion: {
            ...resident.completion,
            resultText: full.completion?.resultText,
            fallbackResultText: full.completion?.fallbackResultText,
            terminalReply: full.completion?.terminalReply,
          },
        }
      : {}),
  });
  bindGatewayContextResolver(restored, getGatewayContextResolver(resident));
  return immutableSubagentRun(restored);
}

export function immutableSubagentRunSessionList(entry: SubagentRunRecord): SubagentRunReadRecord {
  const prepared = immutableRunFacts.get(entry);
  if (prepared?.sessionList) {
    return prepared.sessionList;
  }
  prepareGatewayContextBindingOwner(entry);
  freezeSubagentRunReadRecord(entry);
  const projection = freezeSubagentRunReadRecord(projectSubagentRunForSessionList(entry));
  const childAuthority = resolveSubagentChildAuthority(entry);
  const childAgentId =
    childAuthority.status === "mismatch"
      ? resolveSubagentChildAgentId(entry)
      : childAuthority.childAgentId;
  immutableRunFacts.set(entry, {
    sessionList: projection,
    childAuthority,
    childAgentId,
  });
  immutableRunFacts.set(projection, {
    childAgentId:
      entry.childAgentId === projection.childAgentId
        ? childAgentId
        : resolveSubagentChildAgentId(projection),
  });
  return projection;
}

export function prepareSubagentRunReadRecord(record: SubagentRunReadRecord): void {
  freezeSubagentRunReadRecord(record);
  immutableRunFacts.set(record, { childAgentId: resolveSubagentChildAgentId(record) });
}

export function getRecordedSubagentReadChildAgentId(entry: SubagentRunReadRecord) {
  const facts = immutableRunFacts.get(entry);
  return facts ? facts.childAgentId : resolveSubagentChildAgentId(entry);
}

export function getRecordedSubagentChildAuthority(entry: SubagentRunRecord) {
  return immutableRunFacts.get(entry)?.childAuthority ?? resolveSubagentChildAuthority(entry);
}

export function immutableSubagentRun(entry: SubagentRunRecord): SubagentRunRecord {
  immutableSubagentRunSessionList(entry);
  return entry;
}

export function bindImmutableSubagentRun(entry: SubagentRunRecord): SubagentRunSqliteRow {
  immutableSubagentRun(entry);
  const facts = immutableRunFacts.get(entry)!;
  const retained = facts.binding?.deref();
  if (retained) {
    return retained;
  }
  const binding = bindSubagentRunRecord(entry);
  facts.binding = new WeakRef(binding);
  return binding;
}

export function freezeSubagentRunReadRecord<T extends SubagentRunReadRecord>(record: T): T {
  freezeValue(record);
  return record;
}

const emptyRunBucket: readonly SubagentRunRecord[] = Object.freeze([]);

const collectorsByChildSessionOwner = new SubagentRunIndex((entry) =>
  entry.collect === true ? childSessionOwnerKey(entry) : undefined,
);
const childSessionCandidatesByKey = new SubagentRunIndex((entry) => entry.childSessionKey);
const runsByChildSessionOwner = new SubagentRunIndex(childSessionOwnerKey);
const runsByRequesterSessionKey = new SubagentRunIndex((entry) => entry.requesterSessionKey);
const runsByCollectorGroupKey = new SubagentRunIndex(collectorGroupKey);
const runIndexes = [
  collectorsByChildSessionOwner,
  childSessionCandidatesByKey,
  runsByChildSessionOwner,
  runsByRequesterSessionKey,
  runsByCollectorGroupKey,
];

function childSessionOwnerKey(entry: {
  childSessionKey: string;
  childAgentId?: string;
}): string | undefined {
  const owner = resolveSubagentChildAgentId(entry);
  return owner ? `${owner.length}:${owner}${entry.childSessionKey}` : undefined;
}

function collectorGroupKey(entry: SubagentRunRecord): string | undefined {
  if (entry.collect !== true || !entry.groupId) {
    return undefined;
  }
  return JSON.stringify([
    entry.swarmRequesterSessionKey ?? entry.requesterSessionKey,
    entry.groupId,
  ]);
}

type SubagentRetirementObservation =
  | ({ entry: SubagentRunRecord; state: "selected" | "retired" } & Pick<
      SubagentRunRecord,
      "generation" | "createdAt"
    >)
  | { entry?: never; generation?: never; createdAt?: never; state: "superseded" };

type SubagentRetirementPublication = {
  key: object;
  promise: Promise<void>;
  resolve: () => void;
  settled: boolean;
};

const retirementPublications = new Map<object, Set<SubagentRetirementPublication>>();

export function waitForSubagentRetirementPublication(
  observed: SubagentRunRecord,
): Promise<void> | undefined {
  const entry = getCurrentSubagentRunOwner(subagentRuns, observed) ?? observed;
  const pending = retirementPublications.get(getSubagentRunRuntimeKey(entry));
  if (!pending?.size) {
    return undefined;
  }
  return Promise.all([...pending].map((publication) => publication.promise)).then(() => undefined);
}

export function hasPendingSubagentRetirementPublication(observed: SubagentRunRecord): boolean {
  const entry = getCurrentSubagentRunOwner(subagentRuns, observed) ?? observed;
  return Boolean(retirementPublications.get(getSubagentRunRuntimeKey(entry))?.size);
}

function completeRetirementPublication(publication: SubagentRetirementPublication): void {
  if (publication.settled) {
    return;
  }
  publication.settled = true;
  const pending = retirementPublications.get(publication.key);
  pending?.delete(publication);
  if (pending?.size === 0) {
    retirementPublications.delete(publication.key);
  }
  publication.resolve();
}

class SubagentRunMap extends Map<string, SubagentRunRecord> {
  readLookup = new SubagentSessionReadLookup();
  #mutationRevision = 0;

  get mutationRevision(): number {
    return this.#mutationRevision;
  }
  readonly workIndex = new SubagentRunWorkIndex();
  private readonly completionAuthorities = new Map<object, SubagentCompletionCustody>();
  private readonly retiredCompletionEntries = new WeakSet<object>();

  retireCompletionAuthority(observed: SubagentRunRecord): void {
    const entry = this.currentValue(observed);
    this.retiredCompletionEntries.add(getSubagentRunRuntimeKey(entry));
    this.releaseCompletionAuthority(entry);
  }

  isCompletionAuthorityRetired(entry: SubagentRunRecord): boolean {
    return this.retiredCompletionEntries.has(getSubagentRunRuntimeKey(entry));
  }

  private currentValue(entry: SubagentRunRecord): SubagentRunRecord {
    return getCurrentSubagentRunOwner(this, entry) ?? entry;
  }

  bindCompletionAuthority(
    row: SubagentRunRecord,
    source: SubagentCompletionCustody["authority"],
    requesterRunInstance?: OperationalRunInstanceRef,
    requesterCompletion?: SubagentCompletionCustody["requesterCompletion"],
    producingRunModel?: SubagentCompletionCustody["producingRunModel"],
  ) {
    const entry = this.currentValue(row);
    const key = getSubagentRunRuntimeKey(entry);
    source.assertCurrent();
    assertRequiredCompletionCustody(entry, source);
    if (
      this.retiredCompletionEntries.has(key) &&
      !isSameSubagentRunOwner(this.get(entry.runId), entry)
    ) {
      throw new Error("Subagent completion retry no longer owns its source");
    }
    this.releaseCompletionAuthority(entry);
    this.retiredCompletionEntries.delete(key);
    const custody: SubagentCompletionCustody = {
      authority: source,
      entry,
      requesterRunInstance,
      requesterCompletion,
      producingRunModel,
      stop: () => source.signal.removeEventListener("abort", revoked),
    };
    const revoked = () => this.releaseCompletionAuthority(custody.entry);
    this.completionAuthorities.set(key, custody);
    source.signal.addEventListener("abort", revoked, { once: true });
    if (source.signal.aborted) {
      revoked();
    }
  }

  bindRequesterRunInstance(entry: SubagentRunRecord, instance?: OperationalRunInstanceRef): void {
    const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(entry));
    if (custody && instance && isSameSubagentRunOwner(this.get(entry.runId), entry)) {
      custody.requesterRunInstance = instance;
      custody.requesterCompletion = { runId: instance.runId };
    }
  }

  getRequesterRunInstance(entry: SubagentRunRecord): OperationalRunInstanceRef | undefined {
    return isSameSubagentRunOwner(this.get(entry.runId), entry)
      ? this.completionAuthorities.get(getSubagentRunRuntimeKey(entry))?.requesterRunInstance
      : undefined;
  }

  getRequesterCompletion(entry: SubagentRunRecord) {
    return isSameSubagentRunOwner(this.get(entry.runId), entry)
      ? this.completionAuthorities.get(getSubagentRunRuntimeKey(entry))?.requesterCompletion
      : undefined;
  }

  getProducingRunModel(entry: SubagentRunRecord) {
    return isSameSubagentRunOwner(this.get(entry.runId), entry)
      ? this.completionAuthorities.get(getSubagentRunRuntimeKey(entry))?.producingRunModel
      : undefined;
  }

  getCompletionProducingRunModel(
    requesterSessionKey: string | undefined,
    turn: {
      internalEvents?: readonly { childSessionKey: string }[];
      inputProvenance?: InputProvenance;
    },
  ) {
    if (!requesterSessionKey) {
      return undefined;
    }
    const childSessionKeys = new Set(turn.internalEvents?.map((event) => event.childSessionKey));
    if (
      turn.inputProvenance?.sourceSessionKey &&
      isCompletionReportInputProvenance(turn.inputProvenance)
    ) {
      childSessionKeys.add(turn.inputProvenance.sourceSessionKey);
    }
    for (const child of getSubagentRunsForRequesterSession(requesterSessionKey)) {
      const model = childSessionKeys.has(child.childSessionKey)
        ? this.getProducingRunModel(child)
        : undefined;
      if (model) {
        return model;
      }
    }
    return undefined;
  }

  releaseRequesterTurn(entry: SubagentRunRecord): void {
    const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(entry));
    if (custody) {
      custody.requesterCompletion = undefined;
    }
  }

  recordRequesterCompletion(sessionKey: string, agentId: string, runId: string): void {
    for (const child of getSubagentRunsForRequesterSession(sessionKey)) {
      const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(child));
      const requesterAgentId = resolveRecordedRequester(child);
      if (custody?.requesterCompletion?.runId === runId && requesterAgentId === agentId) {
        custody.requesterCompletion = { runId, ended: true };
      }
    }
  }

  releaseCompletionAuthority(observed: SubagentRunRecord): void {
    const entry = this.currentValue(observed);
    const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(entry));
    this.completionAuthorities.delete(getSubagentRunRuntimeKey(entry));
    custody?.stop();
    custody?.authority.release();
  }

  private assertCompletionEntryCurrent(entry: SubagentRunRecord): void {
    const current =
      this.get(entry.runId) ??
      this.readLookup
        .selectRunIds(new Set([entry.swarmRunId ?? entry.runId]))
        .map((id) => this.get(id))
        .find((candidate) => candidate && isQueuedSubagentRunRekey(entry, candidate));
    if (current && !isSameSubagentRunOwner(current, entry)) {
      throw new Error("Subagent completion runtime owner is no longer active");
    }
  }

  runWithCompletionAuthority<T>(
    observed: SubagentRunRecord,
    run: (authority?: SubagentCompletionCustody["authority"]) => T,
  ): T {
    const entry = this.currentValue(observed);
    this.assertCompletionEntryCurrent(entry);
    const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(entry));
    assertRequiredCompletionCustody(entry, custody?.authority);
    if (!custody && isSubagentCancellationNotice(entry)) {
      return run();
    }
    try {
      custody?.authority.assertCurrent();
    } catch (error) {
      if (!isSubagentCancellationNotice(entry)) {
        throw error;
      }
      return run();
    }
    return custody ? custody.authority.run(() => run(custody.authority)) : run();
  }

  selectCompletionAuthorityBatch(
    observed: readonly SubagentRunRecord[],
    anchor: SubagentRunRecord,
  ): SubagentRunRecord[] {
    return selectCompletionAuthorityBatch(
      observed.map((entry) => this.currentValue(entry)),
      this.currentValue(anchor),
      this.completionAuthorities,
      this.retiredCompletionEntries,
    );
  }

  hasSameCompletionRequester(observed: readonly SubagentRunRecord[]): boolean {
    return hasSameCompletionRequester(
      observed.map((entry) => this.currentValue(entry)),
      this.completionAuthorities,
    );
  }

  runWithCompletionBatchAuthority<T>(
    observed: readonly SubagentRunRecord[],
    run: (authority?: SubagentCompletionCustody["authority"], requesterCwd?: string) => T,
  ): T {
    return runWithSubagentCompletionBatchAuthority(
      {
        batch: observed.map((entry) => this.currentValue(entry)),
        custodies: this.completionAuthorities,
        assertCurrent: (entry) => this.assertCompletionEntryCurrent(entry),
        runWithAuthority: (entry, work) => this.runWithCompletionAuthority(entry, work),
      },
      run,
    );
  }

  transferCompletionAuthority(previous: SubagentRunRecord, next: SubagentRunRecord): void {
    transferFollowupCohort(previous, next);
    if (
      previous.runId !== next.runId &&
      matchesSubagentChildSessionOwner(previous, next.childSessionKey, next.childAgentId) &&
      (previous.taskRunId ?? previous.runId) === (next.taskRunId ?? next.runId)
    ) {
      for (const child of getSubagentRunsForRequesterSession(previous.childSessionKey)) {
        if (
          !matchesSubagentChildSessionOwner(next, child.requesterSessionKey, child.requesterAgentId)
        ) {
          continue;
        }
        const childCustody = this.completionAuthorities.get(getSubagentRunRuntimeKey(child));
        if (childCustody?.requesterCompletion?.runId === previous.runId) {
          childCustody.requesterCompletion = { runId: next.runId };
        }
      }
    }
    if (this.retiredCompletionEntries.has(getSubagentRunRuntimeKey(previous))) {
      this.retiredCompletionEntries.add(getSubagentRunRuntimeKey(next));
    }
    const custody = this.completionAuthorities.get(getSubagentRunRuntimeKey(previous));
    if (!custody) {
      return;
    }
    this.completionAuthorities.delete(getSubagentRunRuntimeKey(previous));
    custody.entry = next;
    this.completionAuthorities.set(getSubagentRunRuntimeKey(next), custody);
  }

  settleCompletionAuthorities(
    committed: ReadonlyMap<string, SubagentRunRecord>,
    changedRunIds?: readonly string[],
  ): void {
    const changed = changedRunIds && new Set(changedRunIds);
    for (const { entry, requesterRunInstance } of this.completionAuthorities.values()) {
      if (changed && !changed.has(entry.runId)) {
        continue;
      }
      const record = committed.get(entry.runId);
      if (!record && requesterRunInstance) {
        retireAcceptedSessionSpawnCompletionForRun(requesterRunInstance, {
          runId: entry.taskRunId ?? entry.runId,
          childSessionKey: entry.childSessionKey,
        });
      }
      if (
        !record ||
        !isSameSubagentRunOwner(this.get(entry.runId), entry) ||
        record.generation !== entry.generation ||
        ((!record.requesterTurnRunId || record.expectsCompletionMessage === false) &&
          !record.requesterSettleWake &&
          !isSubagentPausedByYield(record) &&
          (record.cleanupCompletedAt !== undefined ||
            record.delivery?.status === "suspended" ||
            isTerminalDiscardedSubagentRun(record) ||
            record.suppressCompletionDelivery === true))
      ) {
        this.releaseCompletionAuthority(entry);
      }
    }
  }

  captureRetirement(
    entry: SubagentRunRecord,
    isSuccessor: (candidate: SubagentRunRecord) => boolean,
  ) {
    const { promise, resolve } = createDeferredCore();
    const publication = {
      key: getSubagentRunRuntimeKey(entry),
      promise,
      resolve,
      settled: false,
    };
    const pending = retirementPublications.get(publication.key);
    if (pending) {
      pending.add(publication);
    } else {
      retirementPublications.set(publication.key, new Set([publication]));
    }
    const initial =
      latestSubagentRun(
        getSubagentRunsForChildSession(entry.childSessionKey, entry.childAgentId),
      ) ?? entry;
    let active = true;
    const observe = (): SubagentRetirementObservation => {
      const successor = latestSubagentRun(
        getSubagentRunsForChildSession(entry.childSessionKey, entry.childAgentId),
        (candidate) =>
          !isSameSubagentRunOwner(candidate, entry) &&
          (candidate.runId === entry.runId ||
            (compareSubagentRunGeneration(candidate, initial) >= 0 &&
              !isSameSubagentRunOwner(candidate, initial))) &&
          isSuccessor(candidate),
      );
      if (!active || successor) {
        return { state: "superseded" };
      }
      const current = getCurrentSubagentRunOwner(this, entry);
      const selected = current ?? entry;
      return {
        entry: selected,
        generation: selected.generation,
        createdAt: selected.createdAt,
        state: current ? "selected" : "retired",
      };
    };
    return {
      get observation() {
        return observe();
      },
      completePublication: () => completeRetirementPublication(publication),
      release: () => {
        active = false;
        completeRetirementPublication(publication);
      },
    };
  }

  captureRegistrationOwnership(
    childSessionKey: string,
    expectedEntry?: SubagentRunRecord,
    childAgentId?: string,
  ) {
    let active = true;
    let accepted = expectedEntry;
    const latest = () =>
      latestSubagentRun(getSubagentRunsForChildSession(childSessionKey, childAgentId));
    const initial = latest();
    const replaced = (observed: SubagentRunRecord | undefined) => {
      const current = latest();
      return current !== undefined && !isSameSubagentRunOwner(current, observed);
    };
    return {
      get superseded() {
        return accepted !== undefined && replaced(accepted);
      },
      assertCurrent: () => {
        if (!active || replaced(accepted ?? initial)) {
          throw new Error("Subagent registration owner changed during preparation");
        }
      },
      accept: (entry: SubagentRunRecord) => {
        if (!active || !matchesSubagentChildSessionOwner(entry, childSessionKey, childAgentId)) {
          throw new Error("Subagent registration owner changed before publication");
        }
        accepted = entry;
        this.commitOwnership(entry);
      },
      release: () => {
        active = false;
      },
    };
  }

  commitOwnership(entry: SubagentRunRecord): void {
    if (isSameSubagentRunOwner(this.get(entry.runId), entry)) {
      publishSubagentRunChanges([entry.childSessionKey], [entry.runId]);
    }
  }

  confirmRetirement(entry: SubagentRunRecord): void {
    publishSubagentRunChanges([entry.childSessionKey], [entry.runId]);
  }

  private publishRuntimeOwner(previous: SubagentRunRecord, entry: SubagentRunRecord): void {
    this.transferCompletionAuthority(previous, entry);
    bindGatewayContextResolver(entry, getGatewayContextResolver(previous));
  }

  publishQueuedSubagentRunRekey(previous: SubagentRunRecord, accepted: SubagentRunRecord): void {
    const current = this.get(accepted.runId);
    if (!current || !isSameSubagentRunOwner(current, accepted)) {
      return;
    }
    if (
      !isSameSubagentRunOwner(previous, current) ||
      !isQueuedSubagentRunRekey(previous, current)
    ) {
      throw new Error("Queued subagent rekey lost its physical execution owner");
    }
    this.publishRuntimeOwner(previous, current);
  }

  bindExecRequestOwners(...args: Parameters<typeof bindSubagentExecRequestOwners>): void {
    bindSubagentExecRequestOwners(...args);
    const current = this.get(args[0].runId);
    if (current) {
      this.readLookup.set(current.runId, current, readSubagentExecRequestOwners(current));
    }
  }

  override set(runId: string, entry: SubagentRunRecord): this {
    const prev = this.get(runId);
    retainSubagentRunRuntimeOwner(prev, entry);
    const sameRun = prev && isSameSubagentRunOwner(prev, entry);
    if (prev !== entry) {
      registerTurnObjectOwner(
        "subagent_run_record",
        entry,
        entry.nativePluginOwner?.pluginId === "codex" ? "codex" : undefined,
        "subagent",
        sameRun ? prev : undefined,
      );
    }
    if (entry.execution.status === "terminal" && !isSubagentPausedByYield(entry)) {
      const status = entry.execution.outcome?.status;
      settleTurnObjectOwner(
        entry,
        status === "timeout"
          ? "aborted"
          : status === "ok" || status === "error"
            ? status
            : undefined,
      );
    }
    if (prev && prev !== entry && sameRun) {
      this.publishRuntimeOwner(prev, entry);
    }
    super.set(runId, entry);
    this.#mutationRevision++;
    this.readLookup.set(runId, entry, readSubagentExecRequestOwners(entry));
    for (const index of runIndexes) {
      index.update(prev, entry);
    }
    this.workIndex.set(runId, entry);
    return this;
  }

  override delete(runId: string): boolean {
    this.readLookup.set(runId, undefined);
    this.workIndex.delete(runId);
    const prev = this.get(runId);
    if (prev) {
      this.#mutationRevision++;
      for (const index of runIndexes) {
        index.update(prev);
      }
    }
    return super.delete(runId);
  }

  override clear(): void {
    for (const { entry } of this.completionAuthorities.values()) {
      this.releaseCompletionAuthority(entry);
    }
    for (const pending of retirementPublications.values()) {
      for (const publication of pending) {
        completeRetirementPublication(publication);
      }
    }
    super.clear();
    this.#mutationRevision++;
    clearGatewayContextResolver(this);
    this.readLookup = new SubagentSessionReadLookup();
    for (const index of runIndexes) {
      index.clear();
    }
    this.workIndex.clear();
    publishSubagentRunChanges();
  }
}

export const subagentRuns = new SubagentRunMap();

export function getSubagentSweepRuns(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  now: number,
): Iterable<SubagentRunRecord> {
  return runs instanceof SubagentRunMap
    ? runs.workIndex.sweepCandidates(now)
    : [...runs.values()].filter((entry) => subagentSweepAt(entry) <= now);
}

export function getSubagentActivationRuns(
  runs: ReadonlyMap<string, SubagentRunRecord>,
): Iterable<SubagentRunRecord> {
  return runs === subagentRuns
    ? subagentRuns.workIndex.activationRuns.values()
    : [...runs.values()].filter(needsSubagentActivation);
}

subscribeSubagentRunChanges("projection", ({ runIds: ids }) => {
  for (const id of ids ?? []) {
    const entry = subagentRuns.get(id);
    subagentRuns.readLookup.set(id, entry, entry && readSubagentExecRequestOwners(entry));
  }
});

export function getSubagentSessionReadLookup(runs: ReadonlyMap<string, SubagentRunRecord>) {
  return runs instanceof SubagentRunMap ? runs.readLookup : new SubagentSessionReadLookup(runs);
}

export function getCurrentSubagentRunOwner(
  runs: Map<string, SubagentRunRecord>,
  observed: SubagentRunRecord,
): SubagentRunRecord | undefined {
  const ids = new Set([observed.runId, observed.swarmRunId ?? observed.runId]);
  for (const id of getSubagentSessionReadLookup(runs).selectRunIds(ids)) {
    const current = runs.get(id);
    if (current && isSameSubagentRunOwner(current, observed)) {
      return current;
    }
  }
  return undefined;
}

export function getSubagentChildSessionCandidates(
  childSessionKey: string,
): readonly SubagentRunRecord[] {
  return childSessionCandidatesByKey.get(childSessionKey) ?? emptyRunBucket;
}

export function getSubagentRunsForChildSession(
  childSessionKey: string,
  childAgentId?: string,
): Iterable<SubagentRunRecord> {
  const key = childSessionOwnerKey({ childSessionKey, childAgentId });
  return (key ? runsByChildSessionOwner.get(key) : undefined) ?? emptyRunBucket;
}

export function getSubagentRunsForRequesterSession(
  requesterSessionKey: string,
): readonly SubagentRunRecord[] {
  return runsByRequesterSessionKey.get(requesterSessionKey) ?? emptyRunBucket;
}

export function* getSubagentRequesterRunCandidates(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  requesterSessionKey: string,
): Iterable<SubagentRunRecord> {
  if (runs === subagentRuns) {
    const bucket = runsByRequesterSessionKey.get(requesterSessionKey) ?? emptyRunBucket;
    yield* bucket.toSorted((left, right) =>
      subagentRuns.readLookup.compareRunOrder(left.runId, right.runId),
    );
    return;
  }
  for (const entry of runs.values()) {
    if (entry.requesterSessionKey === requesterSessionKey) {
      yield entry;
    }
  }
}

export function listSubagentRequesterSessionKeys(): Iterable<string> {
  return runsByRequesterSessionKey.keys();
}

export function getSubagentRunsForCollectorGroup(
  requesterSessionKey: string,
  groupId: string,
  requesterAgentId?: string,
): Iterable<[string, SubagentRunRecord]> {
  const key = JSON.stringify([requesterSessionKey, groupId]);
  return (runsByCollectorGroupKey.get(key) ?? emptyRunBucket)
    .filter((entry) => entry.requesterAgentId === requesterAgentId)
    .map((entry) => [entry.runId, entry]);
}

export function findSwarmCollectorSession(
  childSessionKey?: string,
  childAgentId?: string,
): SubagentRunRecord | undefined {
  const key = childSessionKey?.trim();
  if (!key) {
    return undefined;
  }
  const ownerKey = childSessionOwnerKey({ childSessionKey: key, childAgentId });
  return ownerKey ? collectorsByChildSessionOwner.getLatest(ownerKey) : undefined;
}

export function findAuthorizedSwarmCollectorRequest(params: {
  childSessionKey?: string;
  childAgentId?: string;
  idempotencyKey?: string;
  outputSchema?: Record<string, unknown>;
}): SubagentRunRecord | undefined {
  const idempotencyKey = params.idempotencyKey?.trim();
  if (!idempotencyKey) {
    return undefined;
  }
  const entry = findSwarmCollectorSession(params.childSessionKey, params.childAgentId);
  if (!entry) {
    return undefined;
  }
  return entry.swarmLaunchIdempotencyKey === idempotencyKey &&
    isDeepStrictEqual(entry.outputSchema, params.outputSchema)
    ? entry
    : undefined;
}
