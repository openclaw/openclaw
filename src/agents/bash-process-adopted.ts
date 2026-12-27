import {
  execRequestAbortSignal,
  readExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import {
  adoptReleasedProcess,
  registerSandboxStop,
  type StopOutcome,
} from "../process/supervisor/released-processes.js";
import type { ReleasedProcess } from "../process/supervisor/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createProcessSessionId } from "./bash-process-id.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  listRunningSessions,
  markExited,
  markCancellationRequested,
  type ProcessSession,
} from "./bash-process-registry.js";

const MAX_SERVICES_PER_SESSION = 16;
const MAX_SERVICES_PER_GATEWAY = 64;

const reservations = resolveGlobalSingleton(
  Symbol.for("openclaw.execServiceReservations"),
  () => new Set<{ scopeKey: string | undefined }>(),
);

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
  survivor: { pid?: number; command?: string },
  attach: (onExit: () => void) => { stop: () => Promise<StopOutcome> } | undefined,
) {
  const requestOwners = readExecRequestOwners(parent);
  const owners = parent.accessLossOwners ?? requestOwners;
  const session = createProcessSession({
    ...withExecRequestOwners({}, requestOwners),
    id: createProcessSessionId(),
    command: survivor.command ?? `pid ${survivor.pid}`,
    scopeKey: parent.scopeKey,
    sessionKey: parent.sessionKey,
    startedByTaskRunId: parent.startedByTaskRunId,
    taskOwnershipChecked: parent.taskOwnershipChecked,
    pendingSubagentTask: parent.pendingSubagentTask,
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
    accessLossOwners: parent.accessLossOwners,
    cursorKeyMode: "normal",
    pid: survivor.pid,
    processActivity: { resultSettled: false, lastOutputAtMs: Date.now() },
  });
  const signal = execRequestAbortSignal(owners);
  const cancel = () => {
    session.requestCancelled = true;
    markCancellationRequested(session);
    retainExecRequestProcess(
      owners,
      session.adopted!.stop().then(() => {}),
    );
  };
  const adopted = attach(() => {
    signal?.removeEventListener("abort", cancel);
    session.cleanupUncertain = false;
    markExited(
      session,
      null,
      null,
      "completed",
      session.cancellationRequested ? "manual-cancel" : "exit",
    );
  });
  if (!adopted) {
    return undefined;
  }
  let stopping: ReturnType<typeof adopted.stop> | undefined;
  session.adopted = {
    stop: () =>
      (stopping ??= (async () => {
        const outcome = await adopted.stop();
        if (outcome.status === "uncertain") {
          session.cleanupUncertain = true;
          appendOutput(
            session,
            "stderr",
            `\nOpenClaw could not confirm that ${survivor.pid === undefined ? "sandbox processes" : `pid ${survivor.pid}`} stopped: ${outcome.reason}. It may still be running.\n`,
          );
        }
        return outcome;
      })().finally(() => {
        stopping = undefined;
      })),
  };
  addSession(session);
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) {
    cancel();
  }
  return session;
}

export function adoptExecSurvivors(
  parent: ProcessSession,
  survivors: readonly ReleasedProcess[],
): string[] {
  const adopted = survivors.flatMap((survivor) => {
    const session = adoptSurvivor(parent, survivor, (exit) =>
      adoptReleasedProcess(parent.scopeKey ?? "", survivor, exit),
    );
    return session ? [`${formatProcess(survivor)} as session ${session.id}`] : [];
  });
  return adopted.length > 0
    ? [
        `Still running: ${adopted.join(", ")}. process kill <session> stops one; their later output is discarded.`,
      ]
    : [];
}

export function adoptSandboxGroup(
  parent: ProcessSession,
  probe: () => Promise<boolean>,
  terminate: () => Promise<void>,
  release?: () => void,
) {
  const group = adoptSurvivor(parent, { command: parent.command }, (onExit) => {
    let done = false;
    let stopping = false;
    let delay = 2000;
    let timer: NodeJS.Timeout;
    const finish = () => {
      if (!done) {
        done = true;
        unregister();
        clearTimeout(timer);
        try {
          release?.();
        } finally {
          onExit();
        }
      }
    };
    const check = async () => {
      if (!(await probe().catch(() => true)) && !stopping) {
        finish();
      } else if (!done) {
        delay = Math.min(30000, delay * 2);
        timer = setTimeout(() => {
          void check();
        }, delay).unref();
      }
    };
    timer = setTimeout(() => {
      void check();
    }, delay).unref();
    return {
      async stop() {
        if (done) {
          return { status: "stopped" };
        }
        stopping = true;
        try {
          await terminate();
          finish();
          return { status: "stopped" };
        } catch {
          return { status: "uncertain", reason: "sandbox cleanup failed" };
        } finally {
          stopping = false;
        }
      },
    };
  })!;
  const unregister = registerSandboxStop(group.adopted!.stop);
  return group;
}
