import {
  execRequestAbortSignal,
  forkExecRequestOwners,
  withExecRequestOwners,
  readExecRequestOwners,
  retainExecRequestProcess,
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

function adoptSurvivor(parent: ProcessSession, survivor: ReleasedProcess) {
  const requestOwners = readExecRequestOwners(parent);
  const accessLossOwners = forkExecRequestOwners(parent.accessLossOwners);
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
    cursorKeyMode: "normal",
    pid: survivor.pid,
    processActivity: { resultSettled: false, lastOutputAtMs: Date.now() },
  });
  const adopted = adoptReleasedProcess(parent.scopeKey ?? "", survivor, () =>
    markExited(
      session,
      null,
      null,
      "completed",
      session.cancellationRequested ? "manual-cancel" : "exit",
    ),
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
          session.cleanupUncertain = true;
          appendOutput(
            session,
            "stderr",
            `\nOpenClaw could not confirm that pid ${survivor.pid} stopped: ${outcome.reason}. It may still be running.\n`,
          );
        }
        for (const owner of owners ?? []) {
          owner.cleanupUncertain = outcome.status === "uncertain";
        }
        return outcome;
      })().finally(() => {
        stopping = undefined;
      })),
  };
  addSession(session);
  const signal = execRequestAbortSignal(owners);
  const cancel = () => {
    session.requestCancelled = true;
    markCancellationRequested(session);
    const settlement = session.adopted!.stop().then(() => {});
    retainExecRequestProcess(parent.accessLossOwners, settlement);
    retainExecRequestProcess(owners, settlement);
  };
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
): string[] {
  const adopted = survivors.flatMap((survivor) => {
    const session = adoptSurvivor(parent, survivor);
    return session ? [`${formatProcess(survivor)} as session ${session.id}`] : [];
  });
  return adopted.length > 0
    ? [
        `Still running: ${adopted.join(", ")}. process kill <session> stops one; their later output is discarded.`,
      ]
    : [];
}
