import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  SESSION_PROCESS_NAME_MAX_CHARS,
  SESSION_PROCESS_TAIL_MAX_CHARS,
  SESSION_PROCESSES_MAX_BYTES,
  SESSION_PROCESSES_MAX_ROWS,
  type SessionProcessSummary,
} from "../../packages/gateway-protocol/src/schema/session-processes.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import {
  cancelBackgroundExecSession,
  isBackgroundExecCancellable,
  isConfirmedRequestedStop,
} from "./bash-process-control.js";
import {
  compareProcessSessionStartOrder,
  getSession,
  hasDeliveredExit,
  isExitResultAwaited,
  listAwaitedExitsInDelivery,
  listExecSessionsForCancellation,
  listFinishedSessions,
  listPrunedTaskExits,
  type TaskCommandOwner,
  listRunningSessions,
  processSessionInstanceId,
  tail,
  type ProcessSession,
} from "./bash-process-registry.js";
import { renderExecExitLabel } from "./bash-tools.exec-output.js";
import { deriveSessionName, formatProcessListLabel } from "./bash-tools.shared.js";

const MAX_ENDED_TASK_COMMANDS = 5;

export type ProcessObservationScope = {
  scopeKeys: readonly string[];
  agentId: string;
  chatAnswered?: boolean;
};

function inScope(session: ProcessSession, scope: ProcessObservationScope): boolean {
  return Boolean(
    session.scopeKey &&
    scope.scopeKeys.includes(session.scopeKey) &&
    (session.agentId === undefined || session.agentId === scope.agentId) &&
    (session.scopeKey !== "global" || session.agentId === scope.agentId),
  );
}

type BackgroundProcessActivity = { count: number; waiting: boolean };

export function readBackgroundProcessActivity(
  scope: ProcessObservationScope,
): BackgroundProcessActivity {
  const sessions = listRunningSessions().filter(
    (session) => !session.exited && inScope(session, scope),
  );
  return {
    count: sessions.length,
    waiting:
      sessions.some((session) => isExitResultAwaited(session, scope.chatAnswered)) ||
      listAwaitedExitsInDelivery().some(
        (session) => inScope(session, scope) && isExitResultAwaited(session, scope.chatAnswered),
      ),
  };
}

export function prepareBackgroundProcessActivity() {
  type ScopeActivity = BackgroundProcessActivity & { promised: boolean };
  const activity = new Map<string, Map<string | undefined, ScopeActivity>>();
  const waitingScopes = new Set<string>();
  const undelivered = new Set(listAwaitedExitsInDelivery());
  for (const session of [...listRunningSessions(), ...undelivered]) {
    const { scopeKey, agentId } = session;
    const ended = undelivered.has(session);
    if (
      (session.exited && !ended) ||
      !scopeKey ||
      (scopeKey === "global" && agentId === undefined)
    ) {
      continue;
    }
    let agents = activity.get(scopeKey);
    if (!agents) {
      activity.set(scopeKey, (agents = new Map()));
    }
    const current = agents.get(agentId);
    const waiting = isExitResultAwaited(session);
    agents.set(agentId, {
      count: (current?.count ?? 0) + (ended ? 0 : 1),
      waiting: current?.waiting === true || waiting,
      promised: current?.promised === true || isExitResultAwaited(session, true),
    });
    if (waiting) {
      waitingScopes.add(scopeKey);
    }
  }
  const read = ({
    scopeKeys,
    agentId,
    chatAnswered,
  }: ProcessObservationScope): BackgroundProcessActivity => {
    const kind = chatAnswered ? "promised" : "waiting";
    let count = 0;
    let waiting = false;
    for (let i = 0; i < scopeKeys.length; i++) {
      const key = scopeKeys[i]!;
      if (scopeKeys.indexOf(key) !== i) {
        continue;
      }
      const agents = activity.get(key);
      const owned = agents?.get(agentId);
      const legacy = agents?.get(undefined);
      count += (owned?.count ?? 0) + (legacy?.count ?? 0);
      waiting ||= owned?.[kind] === true || legacy?.[kind] === true;
    }
    return { count, waiting };
  };
  return Object.assign(read, {
    candidateSessionIdsOrKeys: (): ReadonlySet<string> => waitingScopes,
  });
}

export function listAutomationRunScopeKeys(automationKey: string, processId?: string): string[] {
  const keys = new Set<string>();
  for (const { id, scopeKey } of [...listRunningSessions(), ...listFinishedSessions()]) {
    const { baseSessionKey, runId } = parseCronRunScopeSuffix(scopeKey);
    if (
      scopeKey &&
      runId &&
      baseSessionKey === automationKey &&
      (processId === undefined || id === processId)
    ) {
      keys.add(scopeKey);
    }
  }
  return [...keys];
}

export function readBackgroundProcesses(
  scope: ProcessObservationScope,
  canStop: (scopeKey: string) => boolean = () => true,
): {
  processes: SessionProcessSummary[];
  truncated: boolean;
} {
  const sessions = [...listRunningSessions(), ...listFinishedSessions()]
    .filter((session) => inScope(session, scope))
    .toSorted(
      (a, b) => Number(a.exited) - Number(b.exited) || compareProcessSessionStartOrder(a, b),
    );
  const processes: SessionProcessSummary[] = [];
  let bytes = 0;
  for (const session of sessions) {
    const output = tail(session.tail, SESSION_PROCESS_TAIL_MAX_CHARS);
    const row: SessionProcessSummary = {
      processId: session.id,
      instanceId: processSessionInstanceId(session),
      name: truncateUtf16Safe(
        session.title || deriveSessionName(session.command) || session.command,
        SESSION_PROCESS_NAME_MAX_CHARS,
      ),
      status: isConfirmedRequestedStop(session) ? "killed" : (session.terminalStatus ?? "running"),
      startedAt: session.startedAt,
      ...(session.endedAt !== undefined ? { endedAt: session.endedAt } : {}),
      tail: output,
      truncated: session.truncated || session.totalOutputChars > output.length,
      canStop:
        isBackgroundExecCancellable(session) &&
        (!session.cancellationRequested || session.cleanupUncertain === true) &&
        canStop(session.scopeKey!),
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.exitSignal !== undefined ? { exitSignal: session.exitSignal } : {}),
      ...(session.exitReason !== undefined ? { exitReason: session.exitReason } : {}),
    };
    bytes += Buffer.byteLength(JSON.stringify(row), "utf8");
    if (processes.length >= SESSION_PROCESSES_MAX_ROWS || bytes > SESSION_PROCESSES_MAX_BYTES) {
      break;
    }
    processes.push(row);
  }
  return { processes, truncated: processes.length < sessions.length };
}

export function describeEndedTaskCommands(
  matches: (session: TaskCommandOwner) => boolean,
  endedAt: number,
  childSessionKey: string,
): string | undefined {
  const sessions = listExecSessionsForCancellation()
    .filter(matches)
    .toSorted((a, b) => -compareProcessSessionStartOrder(a, b));
  const stopped = sessions.filter(
    (session) =>
      !session.exited ||
      ((session.endedAt ?? 0) >= endedAt &&
        (session.startedAt <= endedAt ||
          session.requestCancelled ||
          session.cancellationRequested)),
  );
  const results = sessions.filter(
    (session) =>
      !stopped.includes(session) &&
      session.backgrounded &&
      !session.cancellationRequested &&
      !session.requestCancelled &&
      !hasDeliveredExit(session),
  );
  const pruned = listPrunedTaskExits(childSessionKey).filter(matches);
  const prunedAtTaskEnd = pruned.filter(
    (exit) =>
      exit.endedAt >= endedAt &&
      (exit.startedAt <= endedAt || exit.requestCancelled || exit.cancellationRequested),
  );
  const status = [...stopped, ...prunedAtTaskEnd].toSorted(
    (a, b) => -compareProcessSessionStartOrder(a, b),
  );
  const unread = [
    ...results.filter((session) => !session.durable?.restoredResult),
    ...pruned.filter(
      (exit) =>
        !prunedAtTaskEnd.includes(exit) && !exit.cancellationRequested && !exit.requestCancelled,
    ),
  ].toSorted((a, b) => -compareProcessSessionStartOrder(a, b));
  const section = <T extends { command: string } | { label: string }>(
    heading: string,
    rows: T[],
    detail: (s: T) => string,
  ) =>
    rows.length === 0
      ? undefined
      : [
          heading,
          ...rows
            .slice(0, MAX_ENDED_TASK_COMMANDS)
            .map(
              (session) =>
                `- ${"label" in session ? session.label : formatProcessListLabel(session.command)} (${detail(session)})`,
            ),
          ...(rows.length > MAX_ENDED_TASK_COMMANDS
            ? [`- ${rows.length - MAX_ENDED_TASK_COMMANDS} more not shown`]
            : []),
        ].join("\n");
  const sections = [
    section("Command status:", status, (session) => {
      const ranUntil = session.endedAt ?? Date.now();
      return `ran ${formatDurationCompact(ranUntil - session.startedAt) ?? "0s"}, ${
        session.cleanupUncertain || session.finalizationFailed
          ? "stop not confirmed"
          : "label" in session || session.exited
            ? isConfirmedRequestedStop(session)
              ? "stopped"
              : `exited, ${renderExecExitLabel(session)}`
            : session.cancellationRequested
              ? "stopping"
              : "still running"
      }`;
    }),
    section(
      "Commands that exited; the worker never received the result:",
      unread,
      renderExecExitLabel,
    ),
    section(
      "Commands that exited:",
      results.filter((session) => session.durable?.restoredResult),
      renderExecExitLabel,
    ),
  ].filter(Boolean);
  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

export function stopBackgroundProcess(
  scope: ProcessObservationScope,
  target: { processId: string; instanceId: string },
): { requested: boolean } {
  const session = getSession(target.processId);
  return {
    requested: Boolean(
      session &&
      inScope(session, scope) &&
      processSessionInstanceId(session) === target.instanceId &&
      cancelBackgroundExecSession(session.id),
    ),
  };
}
