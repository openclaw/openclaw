import {
  execRequestAbortSignal,
  readExecRequestOwners,
  retainExecRequestProcess,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import { adoptReleasedProcess } from "../process/supervisor/released-processes.js";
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
  return `This session runs ${inSession} of ${MAX_SERVICES_PER_SESSION} allowed services (Gateway: ${total} of ${MAX_SERVICES_PER_GATEWAY}). If this command finishes on its own, run it without background: true; it then needs no service slot. Otherwise use process list to see your services and process kill <sessionId> to stop ones you no longer need.`;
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
  survivor: ReleasedProcess,
  releaseEgress: () => void,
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
  const adopted = adoptReleasedProcess(parent.scopeKey ?? "", survivor, () => {
    signal?.removeEventListener("abort", cancel);
    releaseEgress();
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
    releaseEgress();
    return undefined;
  }
  let stopping: ReturnType<typeof adopted.stop> | undefined;
  session.adopted = {
    stop: () =>
      (stopping ??= (async () => {
        releaseEgress();
        const outcome = await adopted.stop();
        if (outcome.status === "uncertain") {
          session.cleanupUncertain = true;
          appendOutput(
            session,
            "stderr",
            `\nOpenClaw could not confirm that pid ${survivor.pid} stopped: ${outcome.reason}. It may still be running.\n`,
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
  revokeEgress?: () => void,
): string[] {
  const egressHolders = new Set(survivors);
  const adopted = survivors.flatMap((survivor) => {
    const session = adoptSurvivor(parent, survivor, () => {
      if (egressHolders.delete(survivor) && egressHolders.size === 0) {
        revokeEgress?.();
      }
    });
    return session ? [`${formatProcess(survivor)} as session ${session.id}`] : [];
  });
  return adopted.length > 0
    ? [
        `Still running: ${adopted.join(", ")}. process kill <session> stops one; their later output is discarded.`,
      ]
    : [];
}
