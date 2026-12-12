import {
  execRequestAbortSignal,
  forkExecRequestOwners,
  withExecRequestOwners,
  readExecRequestOwners,
  retainExecRequestProcess,
  setExecRequestCleanupUncertain,
} from "../infra/exec-request-context.js";
import { adoptReleasedProcess } from "../process/supervisor/released-processes.js";
import type { ManagedRun, ReleasedProcess } from "../process/supervisor/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createProcessSessionId } from "./bash-process-id.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  listRunningSessions,
  listFinishedSessions,
  markExited,
  markCancellationRequested,
  type ProcessSession,
} from "./bash-process-registry.js";

/** Declared services (`background: true`) are admitted, never evicted. Survivors are tracked, not counted. */
const MAX_SERVICES_PER_SESSION = 16;
const MAX_SERVICES_PER_GATEWAY = 64;

// Background starts hold a slot from admission until their session is running
// or startup fails, so concurrent starts cannot pass the limit together.
const reservations = resolveGlobalSingleton(
  Symbol.for("openclaw.execServiceReservations"),
  () => new Set<{ scopeKey: string | undefined }>(),
);

/** Explain the limit when a new service would cross it; undefined when there is room. */
function serviceCapacityError(scopeKey: string | undefined): string | undefined {
  const running = listRunningSessions().filter(
    (session) => session.independentService === true && !session.exited,
  );
  const reserved = [...reservations];
  const inSession =
    running.filter((session) => session.scopeKey === scopeKey).length +
    reserved.filter((reservation) => reservation.scopeKey === scopeKey).length;
  const total = running.length + reserved.length;
  if (inSession < MAX_SERVICES_PER_SESSION && total < MAX_SERVICES_PER_GATEWAY) {
    return undefined;
  }
  return `This session runs ${inSession} of ${MAX_SERVICES_PER_SESSION} allowed services (Gateway: ${total} of ${MAX_SERVICES_PER_GATEWAY}). Use process list to see them and process kill <sessionId> to stop ones you no longer need.`;
}

/**
 * Admit one new service or throw the limit error. Dispose the slot once the
 * service is a running session (it then counts itself) or startup failed.
 */
export function reserveServiceSlot(
  scopeKey: string | undefined,
  isService = true,
): Disposable | undefined {
  if (!isService) {
    return undefined;
  }
  const capacityError = serviceCapacityError(scopeKey);
  if (capacityError) {
    throw new Error(`Cannot start another background service. ${capacityError}`);
  }
  const reservation = { scopeKey };
  reservations.add(reservation);
  return {
    [Symbol.dispose]: () => {
      reservations.delete(reservation);
    },
  };
}

function formatProcess({ pid, command }: ReleasedProcess): string {
  return command ? `pid ${pid} (${command})` : `pid ${pid}`;
}

function adoptSurvivor(
  parent: ProcessSession,
  survivor: ReleasedProcess,
  requestCleanup?: ProcessSession["requestCleanup"],
) {
  const requestOwners = readExecRequestOwners(parent);
  const inheritedAccessLossOwners = parent.accessLossOwners;
  const accessLossOwners = forkExecRequestOwners(inheritedAccessLossOwners);
  const owners = accessLossOwners ?? requestOwners;
  const session = createProcessSession({
    ...withExecRequestOwners({}, requestOwners),
    id: createProcessSessionId(),
    command: survivor.command ?? `pid ${survivor.pid}`,
    scopeKey: parent.scopeKey,
    sessionKey: parent.sessionKey,
    agentId: parent.agentId,
    cleanupMs: parent.cleanupMs,
    notifyOnExit: false,
    notifyOnExitEmptySuccess: false,
    exitNotified: false,
    startedAt: Date.now(),
    cwd: parent.cwd,
    maxOutputChars: parent.maxOutputChars,
    pendingMaxOutputChars: parent.pendingMaxOutputChars,
    totalOutputChars: 0,
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    pendingOutputDropped: false,
    exited: false,
    truncated: false,
    backgrounded: true,
    accessLossOwners,
    requestCleanup,
    cursorKeyMode: "normal",
    pid: survivor.pid,
    processActivity: { resultSettled: false, lastOutputAtMs: Date.now() },
  });
  const signal = requestCleanup ? undefined : execRequestAbortSignal(owners);
  const cancel = () => {
    session.requestCancelled = true;
    markCancellationRequested(session);
    const settlement = session.adopted!.stop().then(() => {});
    retainExecRequestProcess(inheritedAccessLossOwners, settlement);
    retainExecRequestProcess(owners, settlement);
  };
  const adopted = adoptReleasedProcess(
    parent.scopeKey ?? "",
    survivor,
    () => {
      session.cleanupUncertain = false;
      if (adopted) {
        setExecRequestCleanupUncertain(owners, adopted, false);
      }
      signal?.removeEventListener("abort", cancel);
      markExited(
        session,
        null,
        null,
        "completed",
        session.cancellationRequested ? "manual-cancel" : "exit",
      );
    },
    requestCleanup,
  );
  if (!adopted) {
    return undefined;
  }
  let stopping: ReturnType<typeof adopted.stop> | undefined;
  session.adopted = {
    stop: () =>
      (stopping ??= (async () => {
        const outcome = await adopted.stop();
        session.cleanupUncertain = outcome.status === "uncertain";
        if (outcome.status === "uncertain") {
          appendOutput(
            session,
            "stderr",
            `\nOpenClaw could not confirm that pid ${survivor.pid} stopped: ${outcome.reason}. It may still be running.\n`,
          );
        }
        setExecRequestCleanupUncertain(owners, adopted, session.cleanupUncertain);
        return outcome;
      })().finally(() => {
        stopping = undefined;
      })),
  };
  addSession(session);
  if (requestCleanup) {
    if (parent.requestCancelled) {
      session.requestCancelled = true;
      markCancellationRequested(session);
    }
    return session;
  }
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) {
    cancel();
  }
  return session;
}

/**
 * Adopt every process a completed command left running as a tracked background
 * session of its session. Capacity belongs to declared services only
 * (`reserveServiceSlot`): a survivor neither counts nor is stopped for capacity,
 * so nothing escapes custody and no helper is killed. Returns the lines for the tool result.
 */
export function adoptExecSurvivors(
  parent: ProcessSession,
  survivors: readonly ReleasedProcess[],
  retainedRun?: ManagedRun,
): string[] {
  const owners = readExecRequestOwners(parent);
  let requestCleanup: ProcessSession["requestCleanup"];
  if (retainedRun) {
    const { cancel: cancelRun, waitForStop, waitForExtinction, release, stopTarget } = retainedRun;
    const extinction = waitForExtinction!();
    let active = true;
    let uncertain = false;
    const sessions = () =>
      [...listRunningSessions(), ...listFinishedSessions()].filter(
        (session) => session.requestCleanup === requestCleanup,
      );
    let stopping: ReturnType<NonNullable<ProcessSession["requestCleanup"]>["stop"]> | undefined;
    const setUncertain = (value: boolean) => {
      uncertain = value;
      setExecRequestCleanupUncertain(owners, requestCleanup!, value);
      for (const session of sessions()) {
        session.cleanupUncertain = value;
      }
    };
    requestCleanup = {
      extinction,
      get active() {
        return active;
      },
      get uncertain() {
        return uncertain;
      },
      stop: () =>
        (stopping ??= (async () => {
          for (const session of sessions()) {
            session.requestCancelled = true;
            markCancellationRequested(session);
          }
          cancelRun();
          try {
            if (waitForStop) {
              const outcome = await waitForStop();
              if (outcome.status === "uncertain") {
                throw new Error(outcome.reason);
              }
              setUncertain(false);
              return outcome;
            }
            const result = await extinction;
            if (result?.status === "released") {
              throw new Error("Command ownership was released without stopping its survivors");
            }
            if (result?.status === "uncertain") {
              throw new Error(result.reason);
            }
            setUncertain(false);
            return { status: "stopped" as const };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            setUncertain(true);
            for (const session of sessions()) {
              appendOutput(
                session,
                "stderr",
                `\nCommand cleanup could not be confirmed: ${reason}\n`,
              );
            }
            return { status: "uncertain" as const, reason };
          }
        })().finally(() => {
          stopping = undefined;
        })),
      release: () => release?.() ?? Promise.resolve(undefined),
      stopTarget: (target) =>
        stopTarget?.(target) ??
        Promise.resolve({
          status: "uncertain",
          reason: "Original process owner unavailable",
        }),
    };
    parent.requestCleanup = requestCleanup;
    const signal = execRequestAbortSignal(owners);
    const cancel = () => {
      const attempt = requestCleanup!.stop().then(() => {});
      retainExecRequestProcess(owners, attempt);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    void extinction
      .then(
        (result) => {
          if (uncertain || result?.status === "uncertain") {
            setUncertain(result?.status === "uncertain");
          }
        },
        () => setUncertain(true),
      )
      .finally(() => {
        active = false;
        signal?.removeEventListener("abort", cancel);
      });
    if (signal?.aborted) {
      cancel();
    }
  }
  const adopted: string[] = [];
  for (const survivor of survivors) {
    const session = adoptSurvivor(
      parent,
      survivor,
      survivor.ownedBySupervisor ? requestCleanup : undefined,
    );
    if (session) {
      adopted.push(`${formatProcess(survivor)} as session ${session.id}`);
    }
  }
  if (adopted.length === 0) {
    return [];
  }
  const stop =
    retainedRun && process.platform === "linux"
      ? "process kill <session> requests stopping one. A child whose parent is still running may remain unconfirmed; request Stop ends the whole command"
      : "process kill <session> stops one";
  return [`Still running: ${adopted.join(", ")}. ${stop}; their later output is discarded.`];
}
