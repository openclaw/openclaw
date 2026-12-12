/** Same-process custody for a followup's result across committed yield cohorts. */
import { AsyncLocalStorage } from "node:async_hooks";
import { raceWithTimeout } from "@openclaw/retry";
import {
  assertAgentRunLifecycleGenerationCurrent,
  registerAgentEventLifecycleRotationHandler,
} from "../../../infra/agent-events.js";
import { getAgentRunLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { materializeErrorStack } from "../../../infra/error-graph-internal.js";
import { channelRouteTargetsMatchExact } from "../../../plugin-sdk/channel-route.js";
import { createDeferredCore, type Deferred } from "../../../shared/deferred.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { buildAgentRunTerminalOutcomeFromWaitResult } from "../../agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReceipt } from "../../agent-run-terminal-receipt.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.js";
import type { ProcessSession } from "../../bash-process-registry.js";
import type { EmbeddedAgentRunMeta } from "../../embedded-agent-runner/result.types.js";
import { isSubagentCompletionCancelled } from "../registry/subagent-control-kill-intent.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import { isSameSubagentRunOwner } from "../registry/subagent-run-generation.js";
import { getFollowupCohortOwner, bindFollowupCohortOwner } from "./session-followup-cohort.js";
import type {
  FollowupCohort as Cohort,
  FollowupSettlement,
  FollowupCompletionOwner,
  FollowupExecWake,
  FollowupReply,
  FollowupRequest,
  FollowupCompletionRequest,
  FollowupSuccessor,
} from "./session-followup-completion.types.js";

type CommandWake = FollowupExecWake & { readonly active: boolean };

const state = resolveGlobalSingleton(Symbol.for("openclaw.sessions.followupCompletion"), () => ({
  requests: new AsyncLocalStorage<FollowupRequest>(),
  successors: new AsyncLocalStorage<FollowupSuccessor>(),
  // Logical obligations are indexed by their current physical execution only.
  executions: new Map<string, SessionFollowupCompletion<FollowupCompletionRequest>>(),
  commandWakes: new WeakMap<ProcessSession, WeakRef<CommandWake>>(),
}));
export function readFollowupReply(
  runId: string,
  meta:
    | Pick<
        EmbeddedAgentRunMeta,
        "agentMeta" | "finalAssistantVisibleText" | "terminalReply" | "yielded"
      >
    | undefined,
) {
  const terminalReply = normalizeAgentRunTerminalReplySnapshot(meta?.terminalReply);
  const receipt = normalizeAgentRunTerminalReceipt(meta?.agentMeta?.terminalReceipt);
  return {
    yielded: meta?.yielded === true,
    terminalReply,
    ...(terminalReply?.disposition === "visible"
      ? { replyText: meta?.finalAssistantVisibleText ?? terminalReply.text }
      : {}),
    ...(receipt?.runId === runId && receipt.sourceReplyDelivered
      ? { sourceReplyDelivered: true as const }
      : {}),
  };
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

/** A weak cohort tombstone must survive revocation: missing authority is not System authority. */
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
  state.executions
    .get(params.requesterTurnRunId)
    ?.promoteYield(params.requesterTurnRunId, params.entries, params.rearmGeneration);
}
export function withFollowupSuccessor<T>(successor: FollowupSuccessor, run: () => T): T {
  successor.assertCurrent();
  const invoke = () => state.successors.run(successor, run);
  const custody = successor.owner.request.custody;
  return custody.run ? custody.run(invoke) : invoke();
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
    preparedReply?: FollowupReply["preparedReply"];
    execWake?: FollowupExecWake;
  };
  private cohort?: Cohort;
  private readonly result = createDeferredCore<FollowupReply>();
  private terminal?: FollowupReply;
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

  static takeCommandWake(command: ProcessSession) {
    const wake = state.commandWakes.get(command);
    state.commandWakes.delete(command);
    const current = wake?.deref();
    return current?.active ? current : undefined;
  }

  static armCommandWake(runId: string, commands: readonly ProcessSession[]) {
    const owner = state.executions.get(runId);
    if (!owner?.request.targetAgentId || owner.cohort) {
      return commands;
    }
    const available = commands.filter(
      (command) =>
        command.agentId === owner.request.targetAgentId &&
        command.notifySessionTarget?.sessionKey === owner.request.targetSessionKey &&
        !state.commandWakes.get(command)?.deref()?.active,
    );
    if (!available.length) {
      return available;
    }
    const predecessor = owner.execution;
    let remaining = available.length;
    const wake: CommandWake = {
      ready: predecessor.settled.promise,
      get active() {
        return (
          owner.execution === predecessor &&
          predecessor.execWake === wake &&
          !owner.cohort &&
          !owner.signal.aborted &&
          !owner.terminal
        );
      },
      start(nextRunId, origin) {
        if (!wake.active || !predecessor.yielded) {
          return undefined;
        }
        try {
          owner.assertCurrent();
        } catch (error) {
          owner.close(error);
          return undefined;
        }
        owner.replaceExecution(nextRunId);
        owner.acceptedExecution = true;
        const selfOrigin = owner.request.selfOrigin;
        const differentDestination =
          selfOrigin?.channel &&
          origin?.channel &&
          !channelRouteTargetsMatchExact({ left: selfOrigin, right: origin });
        return (reply) =>
          owner.settleFinishedExecution(
            nextRunId,
            differentDestination && reply.status === "ok" && !reply.yielded
              ? {
                  status: "ok",
                  terminalReply: { disposition: "silent" },
                  sourceReplyDelivered: reply.sourceReplyDelivered,
                }
              : reply,
          );
      },
      release() {
        if (--remaining === 0 && owner.execution === predecessor && predecessor.execWake === wake) {
          predecessor.execWake = undefined;
          if (predecessor.yielded && !owner.cohort && !owner.terminal) {
            void predecessor.settled.promise.then(() =>
              owner.settleFinishedExecution(predecessor.runId, {
                status: "error",
                error:
                  "The command ended before the follow-up could resume. Use process to check its result before running it again.",
              }),
            );
          }
        }
      },
    };
    predecessor.execWake = wake;
    const ref = new WeakRef(wake);
    for (const command of available) {
      state.commandWakes.set(command, ref);
    }
    return available;
  }

  private async settleFinishedExecution(runId: string, reply: FollowupReply) {
    try {
      await this.settle(runId, reply);
    } catch (error) {
      this.close(error);
    } finally {
      this.finishExecution(runId);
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
    this.execution.settled.resolve();
    if (this.terminal) {
      this.result.resolve(this.terminal);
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
  promoteYield(runId: string, entries: readonly SubagentRunRecord[], generation: number) {
    this.assertCurrent();
    if (this.execution.runId !== runId || this.terminal || entries.length === 0) {
      throw new Error("Followup yield does not own the committed completion cohort.");
    }
    this.cohort = { entries, generation };
    for (const entry of entries) {
      bindFollowupCohortOwner(entry, this);
    }
  }
  successor(
    entries: readonly SubagentRunRecord[],
    runId: string,
    assertBatchCurrent: () => void,
  ): FollowupSuccessor {
    const cohort =
      this.cohort ?? (this.execution.runId === runId ? this.execution.admittedCohort : undefined);
    // The settle wake offers the cohort's last partition; earlier partitions already settled.
    if (
      !cohort ||
      entries.length === 0 ||
      !entries.every((entry) =>
        cohort.entries.some((current) => isSameSubagentRunOwner(current, entry)),
      )
    ) {
      throw new Error("Followup completion cohort was replaced.");
    }
    const assertCurrent = () => {
      this.assertCurrent();
      assertBatchCurrent();
      if (
        (this.cohort !== cohort &&
          !(this.execution.runId === runId && this.execution.admittedCohort === cohort)) ||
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
    if (this.cohort !== successor.cohort) {
      throw new Error("Followup handoff no longer permits a new execution.");
    }
    this.replaceExecution(successor.runId, successor.cohort);
  }
  private replaceExecution(runId: string, admittedCohort?: Cohort) {
    state.executions.delete(this.execution.runId);
    this.execution = { runId, settled: createDeferredCore(), yielded: false, admittedCohort };
    this.cohort = undefined;
    this.acceptedExecution = false;
    state.executions.set(runId, this);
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
    if (reply.status === "ok" && reply.yielded && (this.cohort || this.execution.execWake)) {
      this.execution.yielded = true;
      return { kind: "yielded" };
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
  /** A timeout transfers observation, not result consumption. No second observer is launched. */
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
    const cohorts = [this.cohort, this.execution.admittedCohort].filter(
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
