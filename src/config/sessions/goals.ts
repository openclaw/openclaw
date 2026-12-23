import {
  recordSessionGoalChanged,
  type SessionStateActorType,
} from "../../sessions/session-state-events.js";
import { formatTokenCount } from "../../utils/token-format.js";
import {
  accountSessionGoalUsage,
  buildCreatedSessionGoal,
  buildUpdatedSessionGoalObjective,
  buildUpdatedSessionGoalStatus,
  resolveGoalRuntimeRefusal,
  SessionGoalTransitionError,
} from "./goals-transitions.js";
import { patchSessionEntryCore } from "./session-accessor.js";
import { withSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import type { SessionEntry, SessionGoal, SessionGoalStatus } from "./types.js";

type SessionGoalSnapshot = {
  status: "missing" | "found";
  goal?: SessionGoal;
};

type SessionGoalStoreOptions = {
  sessionKey: string;
  storePath?: string;
  now?: number;
  fallbackEntry?: SessionEntry;
  persist?: boolean;
  actor?: { type: SessionStateActorType; id?: string };
  agentId?: string;
};

type CreateSessionGoalOptions = SessionGoalStoreOptions & {
  objective: string;
  tokenBudget?: number;
  agentHarnessId?: string;
};

type SessionGoalMutationTarget = SessionGoalStoreOptions & {
  expectedGoalId?: string;
  priorAgentGoalUpdate?: Pick<SessionGoal, "id" | "updatedAt">;
};

type UpdateSessionGoalStatusOptions = SessionGoalMutationTarget & {
  status: Extract<SessionGoalStatus, "active" | "paused" | "blocked" | "complete">;
  note?: string;
};

function assertGoalTarget(entry: SessionEntry, options: SessionGoalMutationTarget): void {
  const goal = entry.goal;
  if (options.expectedGoalId !== undefined && goal?.id !== options.expectedGoalId) {
    throw new SessionGoalTransitionError("Goal changed or was cleared; review the current goal.");
  }
  const prior = options.priorAgentGoalUpdate;
  if (
    options.actor?.type === "agent" &&
    entry.startedAt !== undefined &&
    entry.endedAt === undefined &&
    goal &&
    goal.updatedAt > Math.max(entry.startedAt, goal.createdAt) &&
    (prior?.id !== goal.id || prior.updatedAt !== goal.updatedAt)
  ) {
    throw new SessionGoalTransitionError("goal changed after this turn started");
  }
}

function nowMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
}

function recordGoalChange(
  options: SessionGoalStoreOptions,
  entry: SessionEntry,
  summary: string,
): Promise<void> {
  return recordSessionGoalChanged({
    sessionKey: options.sessionKey,
    entry,
    actor: options.actor,
    agentId: options.agentId,
    summary,
  });
}

export function resolveSessionGoalDisplayState(
  entry: Parameters<typeof accountSessionGoalUsage>[0],
  now?: number,
  options?: { adoptFreshBaseline?: boolean },
): SessionGoal | undefined {
  return accountSessionGoalUsage(entry, nowMs(now), options);
}

export function formatSessionGoalStatus(goal: SessionGoal | undefined): string {
  if (!goal) {
    return "No goal for this session.\nStart one with /goal start <objective>.";
  }
  const budget =
    goal.tokenBudget === undefined
      ? ""
      : `Token budget: ${formatTokenCount(goal.tokensUsed)}/${formatTokenCount(goal.tokenBudget)}`;
  const note = goal.lastStatusNote ? `Last status note: ${goal.lastStatusNote}` : "";
  const commands = resolveGoalCommandHint(goal.status);
  return [
    "Goal",
    `Status: ${goal.status}`,
    `Objective: ${goal.objective}`,
    `Tokens used: ${formatTokenCount(goal.tokensUsed)}`,
    ...(budget ? [budget] : []),
    `Settled automatic turns: ${goal.continuationTurns}`,
    ...(note ? [note] : []),
    "",
    `Commands: ${commands}`,
  ].join("\n");
}

function resolveGoalCommandHint(status: SessionGoalStatus): string {
  switch (status) {
    case "active":
      return [
        "/goal edit <objective>, /goal pause, /goal complete, /goal clear",
        "If progress stops, check queued inputs and worker results. When the session is idle, use /goal resume.",
      ].join("\n");
    case "paused":
    case "blocked":
    case "usage_limited":
    case "budget_limited":
      return "/goal resume, /goal edit <objective>, /goal clear";
    case "complete":
      return "/goal resume, /goal clear";
  }
  return "/goal";
}

export async function getSessionGoal(
  options: SessionGoalStoreOptions,
): Promise<SessionGoalSnapshot> {
  const now = nowMs(options.now);
  if (options.persist === false) {
    return withSessionEntryReadOnlyInWorker(
      { sessionKey: options.sessionKey, storePath: options.storePath },
      () => {},
      async (read) => {
        if (!read.ok) {
          throw read.error;
        }
        const entry = read.value ?? options.fallbackEntry;
        const goal = entry
          ? resolveSessionGoalDisplayState(entry, now, { adoptFreshBaseline: false })
          : undefined;
        return goal ? { status: "found", goal } : { status: "missing" };
      },
    );
  }
  let goal: SessionGoal | undefined;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const accounted = accountSessionGoalUsage(entry, now);
      goal = accounted;
      if (!accounted || JSON.stringify(accounted) === JSON.stringify(entry.goal)) {
        return null;
      }
      return { goal: accounted };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (!result || !goal) {
    return { status: "missing" };
  }
  return { status: "found", goal };
}

export async function createSessionGoal(options: CreateSessionGoalOptions): Promise<SessionGoal> {
  const objective = options.objective.trim();
  if (!objective) {
    throw new Error("objective required");
  }
  const initialRefusal = resolveGoalRuntimeRefusal({
    executingAgentHarnessId: options.agentHarnessId,
    sessionKey: options.sessionKey,
  });
  if (initialRefusal) {
    throw new SessionGoalTransitionError(initialRefusal);
  }
  const now = nowMs(options.now);
  let created: SessionGoal | undefined;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      const refusal = resolveGoalRuntimeRefusal({
        executingAgentHarnessId: options.agentHarnessId,
        agentHarnessId: entry.agentHarnessId,
        agentRuntimeOverride: entry.agentRuntimeOverride,
        sessionKey: options.sessionKey,
        acpMeta: entry.acp,
      });
      if (refusal) {
        throw new SessionGoalTransitionError(refusal);
      }
      created = buildCreatedSessionGoal(
        entry,
        { objective, tokenBudget: options.tokenBudget },
        now,
      );
      return { goal: created };
    },
    { fallbackEntry: options.fallbackEntry },
  );
  if (!result || !created) {
    throw new Error("session not found");
  }
  await recordGoalChange(options, result, "goal created");
  return { ...created };
}

export async function updateSessionGoalStatus(
  options: UpdateSessionGoalStatusOptions,
): Promise<SessionGoal> {
  return updateSessionGoal(
    options,
    (entry, now) => {
      assertGoalTarget(entry, options);
      return buildUpdatedSessionGoalStatus(entry, options, now);
    },
    (goal) => `goal status changed to ${goal.status}`,
  );
}

export async function updateSessionGoalObjective(
  options: SessionGoalStoreOptions & { objective: string },
): Promise<SessionGoal> {
  const objective = options.objective.trim();
  if (!objective) {
    throw new Error("objective required");
  }
  return updateSessionGoal(
    options,
    (entry, now) => buildUpdatedSessionGoalObjective(entry, objective, now),
    () => "goal objective changed",
  );
}

async function updateSessionGoal(
  options: SessionGoalStoreOptions,
  update: (entry: SessionEntry, now: number) => SessionGoal,
  summarize: (goal: SessionGoal) => string,
): Promise<SessionGoal> {
  const now = nowMs(options.now);
  let updated: SessionGoal | undefined;
  let foundSession = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      foundSession = true;
      updated = update(entry, now);
      return { goal: updated };
    },
  );
  if (!result || !updated) {
    throw new Error(foundSession ? "goal not found" : "session not found");
  }
  await recordGoalChange(options, result, summarize(updated));
  return { ...updated };
}

export async function clearSessionGoal(options: SessionGoalMutationTarget): Promise<boolean> {
  let removed = false;
  const result = await patchSessionEntryCore(
    { sessionKey: options.sessionKey, storePath: options.storePath },
    (entry) => {
      if (!entry.goal) {
        return null;
      }
      assertGoalTarget(entry, options);
      removed = true;
      return { goal: undefined };
    },
  );
  if (result && removed) {
    await recordGoalChange(options, result, "goal cleared");
  }
  return Boolean(result && removed);
}
