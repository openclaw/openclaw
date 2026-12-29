import { isSameSessionOccurrence } from "../../../config/sessions/session-archive-undo.js";
import { execRequestMatches, type ExecRequestOwner } from "../../../infra/exec-request-context.js";
import {
  isSubagentWaitBlockedBy,
  onHeldSubagentSlotChange,
} from "../../../process/command-queue.state.js";
import type {
  CommandQueueWait,
  SubagentTaskCapacity,
} from "../../../process/command-queue.types.js";
import { SUBAGENT_LANE_PREFIX } from "../../../process/lanes.js";
import type {
  ReplyOperation,
  SessionControllerMailbox,
} from "../../../sessions/session-controller.contracts.js";
import {
  getRpcSourceIdentity,
  isRpcSourceWaitingForTurn,
  isRpcSourceRegistered,
  type RpcSourceRef,
} from "../../../sessions/session-controller.rpc-sources.js";
import { controllerEntryByOperation } from "../../../sessions/session-controller.storage.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { createChangeListeners } from "../../../shared/listeners.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRun,
  isSameSubagentTask,
  latestSubagentRun,
} from "./subagent-run-generation.js";

type Member = {
  sessionKey: string;
  capacity: SubagentTaskCapacity;
  parent?: Member;
  spawningRunId?: string;
};

type Launch = { member: Member; sessionId?: string };
type TaskCaller = { sessionKey: string; operationalRunInstance?: OperationalRunInstanceRef };

const { turns, members, launching, waiting, waitChanges, execTurns } = resolveGlobalSingleton(
  Symbol.for("openclaw.subagentTaskCapacity"),
  () => ({
    turns: new WeakMap<OperationalRunInstanceRef, Member>(),
    members: new WeakMap<object, Member>(),
    launching: new Map<string, Launch>(),
    waiting: new WeakMap<
      ReplyOperation,
      { capacity: SubagentTaskCapacity | undefined; ticket: Readonly<CommandQueueWait> }
    >(),
    waitChanges: new WeakMap<SessionControllerMailbox, ReturnType<typeof createChangeListeners>>(),
    execTurns: new WeakMap<ExecRequestOwner, Map<string, OperationalRunInstanceRef>>(),
  }),
);

function stage(member: Member, runId: string, sessionId?: string) {
  if (launching.has(runId)) {
    throw new Error("Another subagent launch already owns this run.");
  }
  const launch = { member, sessionId };
  launching.set(runId, launch);
  return {
    [Symbol.dispose]() {
      if (launching.get(runId) === launch) {
        launching.delete(runId);
      }
    },
  };
}

function taskForTurn(
  instance: OperationalRunInstanceRef,
  sessionKey: string,
  maxConcurrent: number,
): Member {
  const existing = turns.get(instance);
  if (existing) {
    return existing;
  }
  const root = {
    sessionKey,
    capacity: { maxConcurrent, active: 0, waiting: new Map<string, number>() },
  };
  turns.set(instance, root);
  return root;
}

function controllerTurn(
  controller: string,
  caller: TaskCaller | undefined,
  requesterTurnRunId?: string,
) {
  const instance = caller?.operationalRunInstance;
  return instance &&
    caller.sessionKey === controller &&
    (!requesterTurnRunId || instance.runId === requesterTurnRunId)
    ? instance
    : undefined;
}

export function stageSubagentTaskPeerFollowup(
  caller: TaskCaller | undefined,
  options: {
    requesterSessionKey: string;
    requesterTurnRunId?: string;
    targetSession?: SubagentRunRecord["childSessionIdentity"];
  },
  target: { canonicalKey: string; agentId: string },
  runId: string,
) {
  const { requesterSessionKey, requesterTurnRunId, targetSession } = options;
  const instance = controllerTurn(requesterSessionKey, caller, requesterTurnRunId);
  const sender = instance && turns.get(instance);
  if (
    !sender ||
    sender.sessionKey !== requesterSessionKey ||
    !targetSession ||
    target.canonicalKey === requesterSessionKey
  ) {
    return undefined;
  }
  const retained = latestSubagentRun(
    getSubagentRunsForChildSession(target.canonicalKey, target.agentId),
  );
  if (
    !retained?.childSessionIdentity ||
    retained.collect ||
    !isSameSessionOccurrence(retained.childSessionIdentity, targetSession)
  ) {
    return undefined;
  }
  const peer = members.get(getSubagentRunRuntimeKey(retained));
  return peer?.capacity === sender.capacity
    ? stage(peer, runId, targetSession.sessionId)
    : undefined;
}

export function prepareSubagentTaskLaunch(
  maxConcurrent: number | undefined,
  controller: string,
  caller: TaskCaller | undefined,
  requesterTurnRunId?: string,
) {
  if (maxConcurrent === undefined) {
    return undefined;
  }
  const instance = controllerTurn(controller, caller, requesterTurnRunId);
  if (!instance) {
    throw new Error(
      "maxConcurrentPerTask requires a native spawn from the current controller turn.",
    );
  }
  const parent = taskForTurn(instance, controller, maxConcurrent);
  if (parent.sessionKey !== controller) {
    throw new Error("The spawning turn no longer owns this session.");
  }
  let closed = false;
  let pending: Disposable | undefined;
  return {
    callerUsesTaskSlot: parent.parent !== undefined,
    bind(runId: string, sessionKey: string, sessionId?: string) {
      if (closed || pending) {
        throw new Error("Subagent launch is no longer available.");
      }
      pending = stage(
        { sessionKey, parent, spawningRunId: instance.runId, capacity: parent.capacity },
        runId,
        sessionId,
      );
    },
    [Symbol.dispose]() {
      closed = true;
      pending?.[Symbol.dispose]();
    },
  };
}

export function bindSubagentTaskExecYield(
  caller: TaskCaller | undefined,
  runId: string,
  owners: readonly ExecRequestOwner[] | undefined,
) {
  const instance = caller?.operationalRunInstance;
  if (!instance || instance.runId !== runId || !caller.sessionKey) {
    return;
  }
  for (const owner of owners ?? []) {
    if (
      owner.signal.aborted ||
      !execRequestMatches(owner, { runId, sessionKey: caller.sessionKey })
    ) {
      continue;
    }
    const roots = execTurns.get(owner) ?? new Map<string, OperationalRunInstanceRef>();
    roots.set(runId, instance);
    execTurns.set(owner, roots);
  }
}

export function inheritSubagentTaskExecWake(
  instance: OperationalRunInstanceRef,
  target: { sessionKey: string; sessionId: string; agentId: string },
  resumesRunId: string,
  owners: readonly ExecRequestOwner[] | undefined,
  maxConcurrent: number,
) {
  if (turns.has(instance)) {
    return;
  }
  let source: OperationalRunInstanceRef | undefined;
  for (const owner of owners ?? []) {
    const candidate = execTurns.get(owner)?.get(resumesRunId);
    if (
      !candidate ||
      owner.signal.aborted ||
      !execRequestMatches(owner, { ...target, runId: resumesRunId })
    ) {
      continue;
    }
    if (source && source !== candidate) {
      return;
    }
    source = candidate;
  }
  if (source) {
    const member = taskForTurn(source, target.sessionKey, maxConcurrent);
    if (member.sessionKey === target.sessionKey) {
      turns.set(instance, member);
    }
  }
}

export function watchSubagentTaskMailbox(
  instance: OperationalRunInstanceRef,
  source: RpcSourceRef | undefined,
  sessionId: string,
) {
  if (!source || getRpcSourceIdentity(source).sessionId !== sessionId) {
    return undefined;
  }
  const mailbox = source.input.mailbox;
  const blocked = new AbortController();
  const check = () => {
    const operation = mailbox.claim?.operation;
    const wait = operation && waiting.get(operation);
    if (
      operation?.sessionId === sessionId &&
      !operation.abortSignal.aborted &&
      !operation.result &&
      wait &&
      isRpcSourceRegistered(source) &&
      (source.input.claim === mailbox.claim || isRpcSourceWaitingForTurn(source)) &&
      isSubagentWaitBlockedBy(instance, wait.ticket, wait.capacity)
    ) {
      blocked.abort();
    }
  };
  const stopSlots = onHeldSubagentSlotChange(instance, check);
  if (!stopSlots) {
    return undefined;
  }
  const changes = waitChanges.get(mailbox) ?? createChangeListeners();
  waitChanges.set(mailbox, changes);
  const unsubscribe = changes.subscribe(check);
  check();
  return {
    signal: blocked.signal,
    [Symbol.dispose]() {
      unsubscribe();
      stopSlots();
    },
  };
}

export function trackSubagentLaneWait(
  operation: ReplyOperation | undefined,
  ticket: Readonly<CommandQueueWait> | undefined,
  capacity: SubagentTaskCapacity | undefined,
) {
  if (!operation || !ticket) {
    return undefined;
  }
  const wait = { capacity, ticket };
  waiting.set(operation, wait);
  const mailbox = controllerEntryByOperation.get(operation)?.mailbox;
  if (mailbox) {
    waitChanges.get(mailbox)?.publish();
  }
  return () => {
    if (waiting.get(operation) === wait) {
      waiting.delete(operation);
    }
  };
}

export function registerSubagentTask(entry: SubagentRunRecord) {
  const launch = launching.get(entry.runId);
  if (
    launch &&
    !entry.collect &&
    launch.member.sessionKey === entry.childSessionKey &&
    launch.member.parent?.sessionKey === entry.controllerSessionKey &&
    (!launch.sessionId || launch.sessionId === entry.childSessionIdentity?.sessionId)
  ) {
    members.set(getSubagentRunRuntimeKey(entry), launch.member);
  }
}

export function transferSubagentTask(previous: SubagentRunRecord, next: SubagentRunRecord) {
  const member = members.get(getSubagentRunRuntimeKey(previous));
  if (member && isSameSubagentTask(previous, next) && member.sessionKey === next.childSessionKey) {
    members.set(getSubagentRunRuntimeKey(next), member);
  }
}

export function prepareSubagentTaskWake(
  batch: readonly SubagentRunRecord[],
  runId: string,
  sessionKey: string,
  sessionId?: string,
) {
  const parents = new Set<Member>();
  for (const row of batch) {
    const current = subagentRuns.get(row.runId);
    if (
      !current ||
      !isSameSubagentRun(current, row) ||
      !current.requesterSettleWake?.requesterYieldBatch
    ) {
      continue;
    }
    const child = members.get(getSubagentRunRuntimeKey(current));
    if (
      child?.parent?.sessionKey === sessionKey &&
      child.spawningRunId === current.requesterSettleWake.requesterRunId
    ) {
      parents.add(child.parent);
    }
  }
  const [parent] = parents;
  if (!parent || parents.size !== 1) {
    return undefined;
  }
  const pending = launching.get(runId);
  if (pending?.member === parent && pending.sessionId === sessionId) {
    return undefined;
  }
  return stage(parent, runId, sessionId);
}

export function resolveSubagentTaskExecution(
  instance: OperationalRunInstanceRef | undefined,
  sessionKey: string | undefined,
  sessionId: string,
) {
  if (!instance || !sessionKey) {
    return undefined;
  }
  let member = turns.get(instance);
  if (!member) {
    const launch = launching.get(instance.runId);
    const entry = subagentRuns.get(instance.runId);
    if (launch && (!launch.sessionId || launch.sessionId === sessionId)) {
      member = launch.member;
    } else if (
      entry &&
      !entry.collect &&
      entry.execution.endedAt === undefined &&
      (!entry.childSessionIdentity || entry.childSessionIdentity.sessionId === sessionId)
    ) {
      member = members.get(getSubagentRunRuntimeKey(entry));
    }
  }
  if (!member || member.sessionKey !== sessionKey) {
    return undefined;
  }
  turns.set(instance, member);
  if (!member.parent) {
    return undefined;
  }
  const { capacity } = member;
  return {
    lane: SUBAGENT_LANE_PREFIX + member.parent.sessionKey,
    capacity,
    owner: instance,
  };
}
