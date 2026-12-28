import type { SubagentTaskCapacity } from "../../../process/command-queue.types.js";
import { SUBAGENT_LANE_PREFIX } from "../../../process/lanes.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import type { OperationalRunInstanceRef } from "../../operational-run-instance.js";
import { getSubagentRunsForChildSession, subagentRuns } from "./subagent-registry-memory.js";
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

const { turns, members, launching } = resolveGlobalSingleton(
  Symbol.for("openclaw.subagentTaskCapacity"),
  () => ({
    turns: new WeakMap<OperationalRunInstanceRef, Member>(),
    members: new WeakMap<object, Member>(),
    launching: new Map<string, Launch>(),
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
  return member.parent
    ? { lane: SUBAGENT_LANE_PREFIX + member.parent.sessionKey, capacity: member.capacity }
    : undefined;
}

export function wouldWaitOnSubagentTask(
  instance: OperationalRunInstanceRef | undefined,
  target: string,
  agentId: string,
) {
  const member = instance && turns.get(instance);
  if (!member?.parent) {
    return false;
  }
  for (const entry of getSubagentRunsForChildSession(target, agentId)) {
    if (
      entry.execution.endedAt === undefined &&
      members.get(getSubagentRunRuntimeKey(entry))?.capacity === member.capacity
    ) {
      return true;
    }
  }
  for (const launch of launching.values()) {
    if (launch.member.sessionKey === target && launch.member.capacity === member.capacity) {
      return true;
    }
  }
  return false;
}
