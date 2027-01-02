import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import {
  activeExecRequestOwners,
  cancelExecRequestOwners,
  execRequestMatches,
  readExecRequestOwners,
  waitingExecRequestOwners,
  withholdWaitingResults,
  type ExecRequestIdentity,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import {
  consumeSelectedSystemEventEntries,
  peekExecRequestSystemEventEntries,
} from "../infra/system-events.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { forgetReleasedProcesses } from "../process/supervisor/released-processes.js";
import type { ReleasedProcess } from "../process/supervisor/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  removeNotifyOnExit,
  getSession,
  listExecSessionsForCancellation,
  markCancellationRequested,
  markExecSessionReleased,
  retireExecExitWakes,
  waitForExecSession,
  waitForExecScope,
  type ProcessSession,
} from "./bash-process-registry.js";

export function isBackgroundExecCancellable(
  session: ProcessSession | undefined,
): session is ProcessSession {
  return Boolean(
    session?.backgrounded &&
    !session.exited &&
    !session.finalizing &&
    session.processActivity &&
    !session.processActivity.resultSettled,
  );
}

export function registerOneShotExecScopeCleanup(
  options:
    | {
        oneShotCliRun?: boolean;
        registerRunCleanup?: (cleanup: (reason: string) => Promise<void>) => void;
      }
    | undefined,
  scopeKey: string | undefined,
): void {
  if (!options?.oneShotCliRun || !scopeKey || !options.registerRunCleanup) {
    return;
  }
  const supervisor = getProcessSupervisor();
  const cleanupScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "owned-only" });
  options.registerRunCleanup(async () => {
    const services = await releaseIndependentExecServices(scopeKey);
    const settled = await Promise.allSettled([cleanupScope(), waitForExecScope(scopeKey)]);
    const handedOff = [...services, ...(await forgetReleasedProcesses(scopeKey))];
    if (handedOff.length > 0) {
      process.stderr.write(
        `[openclaw] Left running after this run (OpenClaw no longer tracks them; stop with kill <pid>):\n${handedOff
          .map(({ pid, command }) => `  pid ${pid}${command ? `  ${command}` : ""}`)
          .join("\n")}\n`,
      );
    }
    const failed = settled.find((result) => result.status === "rejected");
    if (failed) {
      throw failed.reason;
    }
  });
}

export function listInFlightExec(scopeKey: string): ProcessSession[] {
  return listExecSessionsForCancellation().filter(
    (session) =>
      session.scopeKey === scopeKey &&
      !session.independentService &&
      !session.adopted &&
      (!session.exited || session.finalizing),
  );
}

export async function waitForInFlightExec(scopeKey: string): Promise<void> {
  await Promise.all(listInFlightExec(scopeKey).map(waitForExecSession));
}

async function releaseIndependentExecServices(scopeKey: string): Promise<ReleasedProcess[]> {
  const supervisor = getProcessSupervisor();
  const services = listExecSessionsForCancellation().filter(
    (session) =>
      session.scopeKey === scopeKey &&
      session.independentService === true &&
      !session.durable &&
      isBackgroundExecCancellable(session),
  );
  const released = await Promise.all(
    services.map(async (session) => {
      const survivors = await supervisor.release(session.id);
      if (survivors === undefined) {
        return [];
      }
      markExecSessionReleased(session);
      return survivors.length > 0 ? survivors : [{ pid: session.pid!, command: session.command }];
    }),
  );
  return released.flat();
}

export function cancelBackgroundExecSession(sessionId: string): boolean {
  const session = getSession(sessionId);
  if (!isBackgroundExecCancellable(session)) {
    return false;
  }
  session.cleanupUncertain = false;
  if (session.adopted) {
    markCancellationRequested(session);
    void session.adopted.stop();
    return true;
  }
  if (session.durable) {
    void session.durable.cancel();
  } else {
    getProcessSupervisor().cancel(sessionId, "manual-cancel");
  }
  markCancellationRequested(session);
  return true;
}

export function isConfirmedRequestedStop(session: ProcessSession): boolean {
  return (
    session.cancellationRequested === true &&
    session.exitReason === "manual-cancel" &&
    session.finalizationFailed !== true
  );
}

async function drainExecSessions(
  sessions: ProcessSession[],
  assertCurrent: () => void,
  label: string,
  matchesAdoption?: (session: ProcessSession) => boolean,
): Promise<void> {
  const accepted: ProcessSession[] = [];
  const failures: unknown[] = [];
  const stop = async (batch: ProcessSession[]) => {
    const stops: Promise<unknown>[] = [];
    try {
      for (const session of batch) {
        assertCurrent();
        if (!session.mcpTask || !session.exited) {
          accepted.push(session);
        }
        session.requestCancelled = true;
        if (!session.exited && !session.finalizing) {
          markCancellationRequested(session);
          if (session.adopted) {
            stops.push(session.adopted.stop());
          } else if (session.durable) {
            stops.push(session.durable.cancel(assertCurrent));
          } else {
            getProcessSupervisor().cancel(session.id, "manual-cancel");
          }
        }
        removeNotifyOnExit(session);
      }
    } catch (error) {
      failures.push(error);
    }
    await Promise.all(stops);
  };
  await stop(sessions);
  const unconfirmed = accepted.filter((session) => session.durable && session.cleanupUncertain);
  await Promise.all(
    accepted
      .filter((session) => !session.adopted && !unconfirmed.includes(session))
      .map(waitForExecSession),
  );
  if (matchesAdoption && !failures.length && accepted.some((session) => !session.adopted)) {
    const captured = new Set(sessions);
    await stop(
      listExecSessionsForCancellation().filter(
        (session) =>
          session.adopted && !session.exited && !captured.has(session) && matchesAdoption(session),
      ),
    );
  }
  if (
    unconfirmed.length > 0 ||
    accepted.some((session) => session.finalizationFailed || session.cleanupUncertain)
  ) {
    failures.push(
      new Error("Command cleanup could not be confirmed; inspect retained process output."),
    );
  }
  if (failures.length > 0) {
    const pids = accepted.flatMap(({ adopted, exited, pid }) =>
      adopted && !exited && pid ? [pid] : [],
    );
    throw new AggregateError(
      failures,
      `${label} command cleanup is still draining${pids.length > 0 ? ` (pid ${pids.join(", ")})` : ""}`,
    );
  }
}

export async function drainAgentExecProcesses(
  agentId: string,
  assertCurrent: () => void,
): Promise<void> {
  const matches = (session: ProcessSession) => session.agentId === agentId;
  await drainExecSessions(
    listExecSessionsForCancellation().filter(matches),
    assertCurrent,
    `Agent ${agentId}`,
    matches,
  );
}

export async function stopTaskExecProcesses(
  matches: (session: ProcessSession) => boolean,
  assertCurrent: () => void,
): Promise<void> {
  const selected = new WeakSet<ProcessSession>();
  const scan = async (): Promise<void> => {
    const sessions = listExecSessionsForCancellation().filter(
      (session) =>
        !selected.has(session) &&
        !session.exited &&
        !session.pendingSubagentTask &&
        matches(session),
    );
    if (sessions.length === 0) {
      return;
    }
    const settled = await Promise.allSettled(
      sessions.map(async (session) => {
        selected.add(session);
        const finish = async () => {
          if (session.exited || session.processActivity?.resultSettled) {
            await waitForExecSession(session);
          } else if (matches(session)) {
            await drainExecSessions([session], assertCurrent, "Task");
          }
        };
        if (session.durable && !session.processActivity?.resultSettled) {
          await session.durable.observe(async () => {
            await finish();
            await scan();
          });
        }
        await finish();
      }),
    );
    await scan();
    const failure = settled.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
  };
  await scan();
}

export async function stopSessionExecProcesses(
  scopeKeys: Iterable<string>,
  assertCurrent: () => void,
  startedBy = Number.POSITIVE_INFINITY,
): Promise<void> {
  const keys = new Set(scopeKeys);
  const matches = (session: ProcessSession) =>
    session.scopeKey !== undefined &&
    keys.has(session.scopeKey) &&
    (session.adopted?.launcherStartedAt ?? session.startedAt) <= startedBy &&
    (!session.exited || session.finalizing === true);
  const selected = new WeakSet<ProcessSession>();
  for (;;) {
    const sessions = listExecSessionsForCancellation().filter(
      (session) => !selected.has(session) && matches(session),
    );
    if (sessions.length === 0) {
      return;
    }
    for (const session of sessions) {
      selected.add(session);
    }
    await drainExecSessions(sessions, assertCurrent, "Session", matches);
  }
}

type RestoredRequester = (source: NonNullable<ProcessSession["operatorSource"]>) => boolean;
let restoration = newRestoration();
let restorationFailed = false;

function newRestoration() {
  const next = createDeferredCore();
  // Nobody may be waiting when it fails.
  next.promise.catch(() => {});
  return next;
}

export function finishRestoringServices(): void {
  restoration.resolve();
}

/** With `closing`, they're restored at the next start instead. */
export function failRestoringServices(error: unknown, closing = false): void {
  restorationFailed ||= !closing;
  restoration.reject(error);
}

/** This Gateway can't tell which background commands of the last one still run. */
export function couldNotRestoreServices(): boolean {
  return restorationFailed;
}

/** The next Gateway in this process restores its services again. */
export function resetRestoredServices(): void {
  restoration.reject(new Error("The Gateway closed before its background commands were restored."));
  restoration = newRestoration();
  restorationFailed = false;
}

/**
 * Stops services restored after a restart, whose requester is known only from their saved record.
 * Waits until all of them are restored.
 */
export async function stopRestoredExecServices(
  startedBy: RestoredRequester | Promise<RestoredRequester>,
): Promise<void> {
  await restoration.promise;
  const isStartedBy = await startedBy;
  await drainExecSessions(
    listExecSessionsForCancellation().filter(
      (session) =>
        session.durable &&
        !session.accessLossOwners &&
        session.operatorSource &&
        (!session.exited || session.finalizing) &&
        isStartedBy(session.operatorSource),
    ),
    () => {},
    "Service",
  );
}

/**
 * The units of restored services that still run, as far as this Gateway knows, and whose record
 * doesn't say who started them.
 */
export function knownServicesWithoutRequester(): string[] {
  return runningWithoutRequester().map((session) => session.unitWithoutRequester!);
}

/** Checks each unit first. One that can't be checked may still run. */
export async function listServicesWithoutRequester(): Promise<string[]> {
  await restoration.promise;
  await Promise.allSettled(
    runningWithoutRequester().map(async (session) => session.durable?.observe()),
  );
  return knownServicesWithoutRequester();
}

function runningWithoutRequester(): ProcessSession[] {
  return listExecSessionsForCancellation().filter(
    (session) =>
      session.unitWithoutRequester &&
      !session.exited &&
      !session.finalizing &&
      !session.processActivity?.resultSettled,
  );
}

function collectExecRequestOwners(
  target: ExecRequestIdentity,
  accept: (identity: ExecRequestIdentity) => boolean = () => true,
  options?: { includeIndependentServices?: boolean },
) {
  const queued = peekExecRequestSystemEventEntries(target);
  const initialSessions = listExecSessionsForCancellation();
  const sessionOwners = (session: ProcessSession) => [
    ...(readExecRequestOwners(session) ?? []),
    ...(options?.includeIndependentServices ? (session.accessLossOwners ?? []) : []),
  ];
  const serviceWakes = initialSessions.filter(
    (session) => session.wakeOwners && (session.notifyOnExit || session.notifyOnExitRemoval),
  );
  const residualOwners = [
    ...initialSessions.flatMap((session) => {
      if (
        session.adopted &&
        !session.mcpTask &&
        !session.requestCancelled &&
        !options?.includeIndependentServices
      ) {
        return [];
      }
      // An exit parked behind a full wake queue has no queued event, so its removal keeps the
      // request that started it stoppable after that turn ends.
      return !session.exited || session.finalizing || session.notifyOnExitRemoval
        ? sessionOwners(session)
        : [];
    }),
    ...serviceWakes.flatMap((session) => session.wakeOwners ?? []),
    ...queued.flatMap(({ events }) =>
      events.flatMap((event) => readExecRequestOwners(event) ?? []),
    ),
    ...waitingExecRequestOwners(),
  ].filter((owner) => execRequestMatches(owner, target) && accept(owner.identity));
  const owners = new Set([...activeExecRequestOwners(target, accept), ...residualOwners]);
  return { owners, queued, initialSessions, sessionOwners, serviceWakes };
}

export function captureExecRequestPresence() {
  const byRun = new Map<string, ExecRequestOwner[]>();
  for (const owner of collectExecRequestOwners({}).owners) {
    for (const runId of owner.turnRunIds) {
      const bucket = byRun.get(runId) ?? [];
      bucket.push(owner);
      byRun.set(runId, bucket);
    }
  }
  return (target: ExecRequestIdentity & { runId: string }) => {
    const candidates = byRun.get(target.runId);
    return (
      candidates !== undefined &&
      (candidates.some((owner) => execRequestMatches(owner, target)) ||
        activeExecRequestOwners(target, () => true).length > 0)
    );
  };
}

export function captureExecRequestCancellation(
  target: ExecRequestIdentity,
  accept?: (identity: ExecRequestIdentity) => boolean,
  options?: { includeIndependentServices?: boolean },
) {
  const { owners, queued, initialSessions, sessionOwners, serviceWakes } = collectExecRequestOwners(
    target,
    accept,
    options,
  );
  const matching = (session: ProcessSession) =>
    sessionOwners(session).some((owner) => owners.has(owner));
  const capturedSessions = initialSessions.filter(matching);
  let wakeSettlement: Promise<PromiseSettledResult<void>[]> | undefined;
  let cancelled = false;
  return {
    owners: [...owners],
    requestRunIds: [...new Set([...owners].flatMap((owner) => Array.from(owner.turnRunIds)))],
    cancel(select: (identity: ExecRequestIdentity) => boolean = () => true, reason?: unknown) {
      if (cancelled || owners.size === 0) {
        return false;
      }
      for (const owner of owners) {
        if (!select(owner.identity)) {
          owners.delete(owner);
        }
      }
      if (owners.size === 0) {
        return false;
      }
      const wakes = serviceWakes.filter((session) =>
        session.wakeOwners?.some((owner) => owners.has(owner)),
      );
      const newlyCancelled = wakes.length > 0 || [...owners].some((owner) => !owner.signal.aborted);
      cancelled = true;
      cancelExecRequestOwners([...owners], reason);
      if (wakes.length) {
        wakeSettlement = Promise.allSettled(retireExecExitWakes(wakes));
      }
      for (const session of listExecSessionsForCancellation().filter(matching)) {
        removeNotifyOnExit(session);
      }
      for (const { sessionKey, events } of queued) {
        consumeSelectedSystemEventEntries(
          sessionKey,
          events.filter((event) =>
            readExecRequestOwners(event)?.some((owner) => owners.has(owner)),
          ),
        );
      }
      return newlyCancelled;
    },
    async settle() {
      const stoppedOwners = new Set([...owners].filter((owner) => owner.signal.aborted));
      if (stoppedOwners.size === 0) {
        return;
      }
      const belongsToStop = (session: ProcessSession) =>
        sessionOwners(session).some((owner) => stoppedOwners.has(owner));
      const sessions = [
        ...new Set([...capturedSessions, ...listExecSessionsForCancellation()]),
      ].filter(belongsToStop);
      let refused = false;
      await Promise.all(
        sessions.map(async (session) => {
          if (session.adopted) {
            return session.adopted.stop();
          }
          if (session.durable && !session.exited && !session.finalizing) {
            await session.durable.cancel();
            if (session.cleanupUncertain) {
              refused = true;
              return;
            }
          }
          return waitForExecSession(session);
        }),
      );
      const pending: Promise<void>[] = [];
      for (const owner of stoppedOwners) {
        for (const settlement of owner.pendingProcesses.keys()) {
          pending.push(settlement);
        }
      }
      // A command that refused to stop may never exit, so don't wait for it.
      if (!refused) {
        await Promise.all(pending);
      }
      // Last, because a command that is still finishing can add its result until here.
      if (cancelled) {
        throwIfSettledRejected(
          await Promise.allSettled(withholdWaitingResults(stoppedOwners)),
          "Could not cancel waiting command results",
        );
      }
      if (wakeSettlement) {
        throwIfSettledRejected(await wakeSettlement, "Could not retire service notifications");
      }
      if (
        refused ||
        [...stoppedOwners].some((owner) => owner.cleanupUncertain) ||
        sessions.some((session) => session.finalizationFailed || session.cleanupUncertain) ||
        listExecSessionsForCancellation().some(
          (session) => session.adopted && session.cleanupUncertain && belongsToStop(session),
        )
      ) {
        throw new Error(
          "Request stopped, but command cleanup could not be confirmed. Inspect its retained process output before retrying.",
        );
      }
    },
  };
}
