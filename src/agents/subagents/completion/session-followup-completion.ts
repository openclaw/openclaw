import { AsyncLocalStorage } from "node:async_hooks";
import { raceWithTimeout } from "@openclaw/retry";
import {
  assertAgentRunLifecycleGenerationCurrent,
  registerAgentEventLifecycleRotationHandler,
} from "../../../infra/agent-events.js";
import { getAgentRunLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import { createDeferredCore, type Deferred } from "../../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { buildAgentRunTerminalOutcomeFromWaitResult } from "../../agent-run-terminal-outcome.js";
import { waitForExecYieldWake } from "../../bash-process-registry.js";
import { isSubagentCompletionCancelled } from "../registry/subagent-control-kill-intent.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { getFollowupCohortOwner, bindFollowupCohortOwner } from "./session-followup-cohort.js";
import type {
  FollowupCohort as Cohort,
  FollowupSettlement,
  FollowupCompletionOwner,
  FollowupReply,
  FollowupRequest,
  FollowupCompletionRequest,
  FollowupSuccessor,
} from "./session-followup-completion.types.js";

const state = resolveGlobalSingleton(Symbol.for("openclaw.sessions.followupCompletion"), () => ({
  requests: new AsyncLocalStorage<FollowupRequest>(),
  successors: new AsyncLocalStorage<FollowupSuccessor>(),
  executions: new Map<string, SessionFollowupCompletion<FollowupCompletionRequest>>(),
}));
function isSelfSend(request: FollowupRequest | FollowupCompletionRequest) {
  return (
    "requesterSessionKey" in request &&
    !request.workerRequester &&
    request.requesterSessionKey === request.targetSessionKey &&
    request.requesterAgentId === request.targetAgentId
  );
}

export function commandWaitScope(runId: string | undefined) {
  if (!runId) {
    return undefined;
  }
  const owner =
    state.executions.get(runId) ??
    Array.from(state.executions.values()).find((candidate) => candidate.ownsCommandWake(runId));
  if (!owner) {
    return undefined;
  }
  return {
    signal: owner.signal,
    acceptsLaunch:
      "workerRequester" in owner.request && owner.request.workerRequester
        ? (launcher: string | undefined) => launcher === runId
        : undefined,
  };
}
export function hasPendingWorkerReply(instance: FollowupRequest["workerRequester"]): boolean {
  if (!instance) {
    return false;
  }
  for (const owner of state.executions.values()) {
    const request = owner.request;
    if (
      "workerRequester" in request &&
      request.workerRequester === instance &&
      owner.accepted &&
      !owner.signal.aborted
    ) {
      return true;
    }
  }
  return false;
}
export function withFollowupRequest<T>(request: FollowupRequest, run: () => T): T {
  return state.requests.run(request, run);
}
export function readFollowupRequest(runId: string, targetSessionKey: string) {
  const request = state.requests.getStore();
  return request?.runId === runId && request.targetSessionKey === targetSessionKey
    ? request
    : undefined;
}
export function readFollowupSuccessor(runId: string, targetSessionKey: string) {
  const successor = state.successors.getStore();
  return successor?.runId === runId && successor.owner.request.targetSessionKey === targetSessionKey
    ? successor
    : undefined;
}

export function getFollowupForCohort(entries: readonly SubagentRunRecord[]) {
  const owner = entries.length ? getFollowupCohortOwner(entries[0]!) : undefined;
  return owner && entries.every((entry) => getFollowupCohortOwner(entry) === owner)
    ? owner
    : undefined;
}
export function promoteFollowupYield(params: {
  requesterTurnRunId: string;
  entries: readonly SubagentRunRecord[];
  rearmGeneration: number | undefined;
}) {
  if (params.rearmGeneration === undefined) {
    return;
  }
  const direct = state.executions.get(params.requesterTurnRunId);
  if (direct) {
    direct.promoteYield(params.requesterTurnRunId, params.entries, params.rearmGeneration);
    return;
  }
  for (const owner of state.executions.values()) {
    if (owner.claimWorkerWake(params.requesterTurnRunId, params.entries)) {
      owner.promoteYield(
        owner.runId,
        params.entries,
        params.rearmGeneration,
        params.requesterTurnRunId,
      );
      return;
    }
  }
}
export function withFollowupSuccessor<T>(successor: FollowupSuccessor, run: () => T): T {
  successor.assertCurrent();
  const invoke = () => state.successors.run(successor, run);
  const custody = successor.owner.request.custody;
  return custody.run ? custody.run(invoke) : invoke();
}

function commandFailure(): FollowupReply {
  return {
    status: "error",
    error: "The command did not resume the chat. Check its result before running it again.",
  };
}

export class SessionFollowupCompletion<
  Request extends FollowupCompletionRequest = FollowupRequest,
> implements FollowupCompletionOwner<Request> {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  private readonly lifecycleGeneration = getAgentRunLifecycleGeneration();
  private execution: {
    runId: string;
    settled: Deferred;
    yielded: boolean;
    admittedCohort?: Cohort;
    finished?: true;
    preparedReply?: FollowupReply["preparedReply"];
  };
  private readonly cohorts = new Set<Cohort>();
  private readonly result = createDeferredCore<FollowupReply>();
  private terminal?: FollowupReply;
  private command?: ReturnType<typeof waitForExecYieldWake>;
  private failure?: FollowupReply;
  private workerVisible = false;
  private acceptedExecution = false;
  private taking = false;
  private consumed = false;
  private readonly revoked: () => void;

  private constructor(readonly request: Request) {
    this.execution = { runId: request.runId, settled: createDeferredCore(), yielded: false };
    this.revoked = () => this.close(new Error("Followup completion authority was revoked."));
    void this.result.promise.catch(() => {});
  }

  static bind<Source extends FollowupRequest | FollowupCompletionRequest>(
    request: Source,
    assertAdmissionCurrent?: () => void,
  ) {
    request.custody.assertCurrent();
    assertAdmissionCurrent?.();
    const owner = new SessionFollowupCompletion(request);
    state.executions.set(request.runId, owner);
    request.custody.signal.addEventListener("abort", owner.revoked, { once: true });
    if (request.custody.signal.aborted) {
      owner.revoked();
    }
    try {
      owner.assertCurrent();
      assertAdmissionCurrent?.();
      return owner;
    } catch (error) {
      owner.close(error);
      throw error;
    }
  }

  static recordPreparedReply(
    runId: string,
    sessionKey: string | undefined,
    prepare: () => NonNullable<FollowupReply["preparedReply"]>,
  ) {
    const owner = state.executions.get(runId);
    if (
      owner?.request.getSourceReplyDeliveryMode &&
      owner.request.targetSessionKey === sessionKey
    ) {
      owner.execution.preparedReply = prepare();
    }
  }

  assertCurrent() {
    this.signal.throwIfAborted();
    assertAgentRunLifecycleGenerationCurrent(this.lifecycleGeneration);
    if (state.executions.get(this.execution.runId) !== this) {
      throw new Error("Followup completion owner was replaced.");
    }
    this.request.custody.assertCurrent();
  }
  get accepted() {
    return this.acceptedExecution;
  }
  get runId() {
    return this.execution.runId;
  }
  markAccepted(runId: string) {
    this.assertCurrent();
    if (!this.ownsExecution(runId)) {
      throw new Error("Followup acceptance belongs to another execution.");
    }
    this.acceptedExecution = true;
  }
  finishExecution(runId: string) {
    if (!this.ownsExecution(runId)) {
      return;
    }
    if (
      this.cohorts.size &&
      this.terminal &&
      "workerRequester" in this.request &&
      this.request.workerRequester
    ) {
      this.retainWorkerAnswer();
    }
    this.execution.finished = true;
    this.execution.settled.resolve();
    this.publishIfComplete();
  }
  private retainWorkerAnswer() {
    if (!this.terminal) {
      return;
    }
    this.workerVisible ||=
      this.terminal.terminalReply?.disposition === "visible" ||
      this.terminal.sourceReplyDelivered === true ||
      this.terminal.workerReplyVisible === true;
    if (this.terminal.status !== "ok") {
      this.failure ??= this.terminal;
    }
    this.terminal = undefined;
    this.execution.yielded = true;
  }
  private publishIfComplete() {
    if (
      this.signal.aborted ||
      !this.execution.finished ||
      (this.command &&
        (!this.terminal || ("workerRequester" in this.request && this.request.workerRequester))) ||
      (!this.terminal && (!this.execution.yielded || this.cohorts.size > 0))
    ) {
      return;
    }
    if (this.terminal && this.terminal.status !== "ok") {
      this.result.resolve(this.terminal);
    } else if (this.failure) {
      this.result.resolve(this.failure);
    } else {
      const reply: FollowupReply = this.terminal ?? {
        status: "ok",
        terminalReply: { disposition: this.workerVisible ? "empty" : "silent" },
      };
      this.result.resolve(this.workerVisible ? { ...reply, workerReplyVisible: true } : reply);
    }
  }
  ownsExecution(runId: string) {
    return !this.signal.aborted && this.execution.runId === runId;
  }
  assertExecutionCurrent(runId: string): void {
    this.assertCurrent();
    if (
      !this.ownsExecution(runId) ||
      this.execution.yielded ||
      this.terminal ||
      !this.acceptedExecution
    ) {
      throw new Error("Followup no longer owns this accepted execution.");
    }
  }
  ownsCommandWake(runId: string) {
    for (const wake of this.command?.pendingWakes() ?? []) {
      if (wake === runId) {
        return true;
      }
    }
    return false;
  }
  claimWorkerWake(runId: string, entries: readonly SubagentRunRecord[]) {
    if (
      !("workerRequester" in this.request && this.request.workerRequester) ||
      !entries.length ||
      entries.some((entry) => entry.requesterSessionKey !== this.request.targetSessionKey) ||
      !this.command ||
      !this.ownsCommandWake(runId)
    ) {
      return false;
    }
    this.command.recordChildYield(runId);
    this.retainWorkerAnswer();
    return true;
  }
  retireWorkerYield(requesterRunId: string, generation: number | undefined, error: string) {
    if (this.signal.aborted) {
      return;
    }
    for (const cohort of this.cohorts) {
      if (cohort.requesterRunId === requesterRunId && cohort.generation === generation) {
        this.cohorts.delete(cohort);
        this.failure ??= { status: "error", error };
        this.publishIfComplete();
        return;
      }
    }
  }
  promoteYield(
    runId: string,
    entries: readonly SubagentRunRecord[],
    generation: number,
    requesterRunId = runId,
  ) {
    this.assertCurrent();
    if (!this.ownsExecution(runId) || this.terminal || entries.length === 0) {
      throw new Error("Followup yield does not own the committed completion cohort.");
    }
    this.cohorts.add({ entries, generation, requesterRunId });
    for (const entry of entries) {
      bindFollowupCohortOwner(entry, this);
    }
  }
  successor(
    entries: readonly SubagentRunRecord[],
    runId: string,
    assertBatchCurrent: () => void,
  ): FollowupSuccessor {
    const matches = (candidate: Cohort) =>
      entries.every((entry) =>
        candidate.entries.some((current) => isSameSubagentRunOwner(current, entry)),
      );
    const admitted = this.ownsExecution(runId) ? this.execution.admittedCohort : undefined;
    const cohort =
      admitted && matches(admitted) ? admitted : Array.from(this.cohorts).find(matches);
    if (!cohort || entries.length === 0) {
      throw new Error("Followup completion cohort was replaced.");
    }
    const assertCurrent = () => {
      this.assertCurrent();
      assertBatchCurrent();
      if (
        (!this.cohorts.has(cohort) &&
          !(this.ownsExecution(runId) && this.execution.admittedCohort === cohort)) ||
        entries.some((observed) => {
          const entry = cohort.entries.find((current) => isSameSubagentRunOwner(current, observed));
          return (
            !entry ||
            getFollowupCohortOwner(entry) !== this ||
            entry.requesterSettleWake?.rearmGeneration !== cohort.generation ||
            isSubagentCompletionCancelled(entry)
          );
        })
      ) {
        throw new Error("Followup successor no longer owns its completion cohort.");
      }
    };
    assertCurrent();
    return { owner: this, cohort, runId, assertCurrent };
  }
  async prepareSuccessor(successor: FollowupSuccessor) {
    successor.assertCurrent();
    await this.execution.settled.promise;
    successor.assertCurrent();
    if (!this.execution.yielded || this.terminal) {
      throw new Error("Followup predecessor did not yield.");
    }
  }
  adopt(successor: FollowupSuccessor) {
    successor.assertCurrent();
    if (!this.execution.yielded || this.terminal) {
      throw new Error("Followup predecessor is not paused.");
    }
    if (!this.cohorts.delete(successor.cohort)) {
      throw new Error("Followup handoff no longer permits a new execution.");
    }
    state.executions.delete(this.execution.runId);
    this.execution = {
      runId: successor.runId,
      settled: createDeferredCore(),
      yielded: false,
      admittedCohort: successor.cohort,
    };
    this.acceptedExecution = false;
    state.executions.set(successor.runId, this);
  }
  async settle(
    runId: string,
    reply: FollowupReply,
    assertExecutionCurrent?: () => void,
  ): Promise<FollowupSettlement> {
    this.assertCurrent();
    assertExecutionCurrent?.();
    if (!this.ownsExecution(runId)) {
      throw new Error("Followup terminal execution was replaced.");
    }
    if (reply.status === "ok" && reply.yielded) {
      const worker = "workerRequester" in this.request && this.request.workerRequester;
      this.workerVisible ||= Boolean(
        worker && (reply.sourceReplyDelivered || reply.workerReplyVisible),
      );
      const selfSend = isSelfSend(this.request);
      const mode = worker ? "all" : this.cohorts.size ? "reserve" : "first";
      if (this.command) {
        this.command.resume(runId, mode);
      } else if (worker || selfSend) {
        const command = waitForExecYieldWake(
          runId,
          this.request.targetSessionKey,
          this.signal,
          mode,
          selfSend,
        );
        this.command = command;
        void command?.settled.then((completed) => {
          this.command = undefined;
          if (!command.reservesOnly() && !completed) {
            this.failure ??= commandFailure();
          }
          this.workerVisible ||= Boolean(worker && completed === true);
          this.publishIfComplete();
        });
      }
      if (this.cohorts.size || this.command) {
        this.execution.yielded = true;
        return { kind: "yielded" };
      }
    }
    const result: FollowupReply =
      reply.status === "ok" && reply.yielded
        ? { status: "error", error: "Followup yielded without a committed completion handoff." }
        : reply;
    if (!buildAgentRunTerminalOutcomeFromWaitResult(result)) {
      throw new Error("Followup execution has no terminal outcome.");
    }
    this.terminal ??= this.request.getSourceReplyDeliveryMode
      ? { ...result, preparedReply: this.execution.preparedReply }
      : result;
    return { kind: "terminal", reply: this.terminal };
  }
  async take(timeoutMs?: number): Promise<FollowupReply | undefined> {
    this.assertCurrent();
    if (this.consumed || this.taking) {
      throw new Error("Followup result already has a consumer.");
    }
    this.taking = true;
    try {
      const reply =
        timeoutMs === undefined
          ? await this.result.promise
          : await raceWithTimeout(this.result.promise, timeoutMs, () => undefined);
      this.assertCurrent();
      if (reply) {
        this.consumed = true;
      }
      return reply;
    } finally {
      this.taking = false;
    }
  }
  replaceCohortEntry(previous: SubagentRunRecord, next: SubagentRunRecord): void {
    const cohorts = [...this.cohorts, this.execution.admittedCohort].filter(
      (cohort): cohort is Cohort =>
        Boolean(cohort?.entries.some((entry) => isSameSubagentRunOwner(entry, previous))),
    );
    if (
      !isSameSubagentRunOwner(previous, next) &&
      ((previous.taskRunId ?? previous.runId) !== (next.taskRunId ?? next.runId) ||
        previous.childSessionKey !== next.childSessionKey ||
        previous.requesterSessionKey !== next.requesterSessionKey ||
        previous.requesterAgentId !== next.requesterAgentId ||
        !next.requesterSettleWake)
    ) {
      return;
    }
    for (const cohort of cohorts) {
      cohort.entries = cohort.entries.map((entry) =>
        isSameSubagentRunOwner(entry, previous) ? next : entry,
      );
    }
  }
  close(error?: unknown) {
    if (this.signal.aborted) {
      return;
    }
    const reason = error ?? new Error("Followup completion custody ended.");
    materializeErrorStack(reason);
    this.lifetime.abort(reason);
    if (state.executions.get(this.execution.runId) === this) {
      state.executions.delete(this.execution.runId);
    }
    this.execution.settled.resolve();
    const rejection = error ?? new Error("Followup completion custody ended.");
    materializeErrorStack(rejection);
    this.result.reject(rejection);
    this.request.custody.signal.removeEventListener("abort", this.revoked);
    this.request.custody.release();
  }
}

registerAgentEventLifecycleRotationHandler("session-followup-completions", () => {
  const failures: unknown[] = [];
  const retainedOwners = [...state.executions.values()];
  for (const owner of retainedOwners) {
    try {
      owner.assertCurrent();
    } catch (reason) {
      try {
        owner.close(reason);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Failed to release retired followup custody");
  }
});
