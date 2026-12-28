import { execRequestMatches, type ExecRequestOwner } from "../../../infra/exec-request-context.js";
import type { SubagentTaskCapacity } from "../../../process/command-queue.types.js";
import { SUBAGENT_LANE_PREFIX } from "../../../process/lanes.js";
import type {
  ReplyOperation,
  SessionControllerMailbox,
} from "../../../sessions/session-controller.contracts.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { createChangeListeners } from "../../../shared/listeners.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import {
  getSubagentRunRuntimeKey,
  isSameSubagentRun,
  isSameSubagentTask,
} from "./subagent-run-generation.js";

type Member = {
  sessionKey: string;
  capacity: SubagentTaskCapacity;
  parent?: Member;
  spawningRunId?: string;
};

type Launch = { member: Member; sessionId?: string };

const { turns, members, launching, waiting, waitChanges, execRoots } = resolveGlobalSingleton(
  Symbol.for("openclaw.subagentTaskCapacity"),
  () => ({
    turns: new WeakMap<OperationalRunInstanceRef, Member>(),
    members: new WeakMap<object, Member>(),
    launching: new Map<string, Launch>(),
    waiting: new WeakMap<ReplyOperation, { capacity: SubagentTaskCapacity }>(),
    waitChanges: new WeakMap<SubagentTaskCapacity, ReturnType<typeof createChangeListeners>>(),
    execRoots: new WeakMap<ExecRequestOwner, Map<string, Member>>(),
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

export function prepareSubagentTaskLaunch(
  maxConcurrent: number | undefined,
  controller: string,
  caller: { sessionKey: string; operationalRunInstance?: OperationalRunInstanceRef } | undefined,
  requesterTurnRunId?: string,
) {
  if (maxConcurrent === undefined) {
    return undefined;
  }
  const instance = caller?.operationalRunInstance;
  if (
    !instance ||
    caller.sessionKey !== controller ||
    (requesterTurnRunId && instance.runId !== requesterTurnRunId)
  ) {
    throw new Error(
      "maxConcurrentPerTask requires a native spawn from the current controller turn.",
    );
  }
  const parent = turns.get(instance) ?? {
    sessionKey: controller,
    capacity: { maxConcurrent, active: 0, waiting: new Map<string, number>() },
  };
  if (parent.sessionKey !== controller) {
    throw new Error("The spawning turn no longer owns this session.");
  }
  turns.set(instance, parent);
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
  instance: OperationalRunInstanceRef | undefined,
  runId: string,
  owners: readonly ExecRequestOwner[] | undefined,
) {
  if (!instance || instance.runId !== runId) {
    return;
  }
  const root = turns.get(instance);
  if (!root || root.parent) {
    return;
  }
  for (const owner of owners ?? []) {
    if (
      owner.signal.aborted ||
      !execRequestMatches(owner, { runId, sessionKey: root.sessionKey })
    ) {
      continue;
    }
    const roots = execRoots.get(owner) ?? new Map<string, Member>();
    roots.set(runId, root);
    execRoots.set(owner, roots);
  }
}

export function inheritSubagentTaskExecWake(
  instance: OperationalRunInstanceRef,
  target: { sessionKey: string; sessionId: string; agentId: string },
  resumesRunId: string,
  owners: readonly ExecRequestOwner[] | undefined,
) {
  if (turns.has(instance)) {
    return;
  }
  let root: Member | undefined;
  for (const owner of owners ?? []) {
    const candidate = execRoots.get(owner)?.get(resumesRunId);
    if (
      !candidate ||
      owner.signal.aborted ||
      !execRequestMatches(owner, { ...target, runId: resumesRunId })
    ) {
      continue;
    }
    if (candidate.sessionKey !== target.sessionKey || (root && root !== candidate)) {
      return;
    }
    root = candidate;
  }
  if (root) {
    turns.set(instance, root);
  }
}

export function watchSubagentTaskMailbox(
  instance: OperationalRunInstanceRef,
  mailbox: SessionControllerMailbox | undefined,
  sessionId: string,
) {
  const member = turns.get(instance);
  if (!member?.parent || !mailbox) {
    return undefined;
  }
  const { capacity } = member;
  const blocked = new AbortController();
  const check = () => {
    const operation = mailbox.claim?.operation;
    if (
      operation?.sessionId === sessionId &&
      !operation.abortSignal.aborted &&
      !operation.result &&
      capacity.active >= capacity.maxConcurrent &&
      waiting.get(operation)?.capacity === capacity
    ) {
      blocked.abort();
    }
  };
  const changes = waitChanges.get(capacity) ?? createChangeListeners();
  waitChanges.set(capacity, changes);
  const unsubscribe = changes.subscribe(check);
  check();
  return { signal: blocked.signal, [Symbol.dispose]: unsubscribe };
}

function trackWait(capacity: SubagentTaskCapacity, operation: ReplyOperation | undefined) {
  if (!operation) {
    return undefined;
  }
  const wait = { capacity };
  waiting.set(operation, wait);
  waitChanges.get(capacity)?.publish();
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
    trackWait: (operation: ReplyOperation | undefined) => trackWait(capacity, operation),
  };
}
