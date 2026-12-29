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
  releaseEgress?: () => void,
) {
  const requestOwners = readExecRequestOwners(parent);
  const owners = parent.accessLossOwners ?? requestOwners;
  const session = createProcessSession({
    ...withExecRequestOwners({}, requestOwners),
    id: createProcessSessionId(),
    command: survivor.command ?? `pid ${survivor.pid}`,
    scopeKey: parent.scopeKey,
    sessionKey: parent.sessionKey,
    sandboxContainerName: parent.sandboxContainerName,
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
    releaseEgress?.();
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
    releaseEgress?.();
    return undefined;
  }
  let stopping: ReturnType<typeof adopted.stop> | undefined;
  session.adopted = {
    launcherStartedAt: parent.startedAt,
    stop: () =>
      (stopping ??= (async () => {
        releaseEgress?.();
        const outcome = await adopted.stop();
        if (outcome.status === "uncertain") {
          session.cleanupUncertain = true;
          appendOutput(
            session,
            "stderr",
            survivor.pid === undefined
              ? `\nSandbox processes may still be running: ${outcome.reason}.\n`
              : `\nOpenClaw could not confirm that pid ${survivor.pid} stopped: ${outcome.reason}. It may still be running.\n`,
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
    const session = adoptSurvivor(
      parent,
      survivor,
      (exit) => adoptReleasedProcess(parent.scopeKey ?? "", survivor, exit),
      () => {
        if (egressHolders.delete(survivor) && egressHolders.size === 0) {
          revokeEgress?.();
        }
      },
    );
    return session ? [`${formatProcess(survivor)} as session ${session.id}`] : [];
  });
  return adopted.length > 0
    ? [
        `Still running: ${adopted.join(", ")}. process kill <session> stops one; their later output is discarded.`,
      ]
    : [];
}

function sandboxStopFailure(error: unknown): string {
  // Backend stderr can include credentials or command output. Return only known categories.
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Sandbox process IDs survived SIGKILL:")) {
    return "sandbox processes survived SIGKILL";
  }
  const code = /^Sandbox process tree cleanup failed with code (\d{1,3})\b/.exec(message);
  if (code) {
    return `sandbox cleanup exited with code ${code[1]}`;
  }
  if (/permission denied|operation not permitted|EACCES|EPERM/i.test(message)) {
    return "sandbox cleanup permission denied";
  }
  if (
    (error instanceof Error && error.name === "TimeoutError") ||
    /timed out|timeout|ETIMEDOUT/i.test(message)
  ) {
    return "sandbox cleanup timed out";
  }
  return "sandbox backend could not confirm cleanup";
}

// A missing scanner cannot identify a worker. Keep only a read-only recovery
// handle in the same registry as other unsettled groups, never on launcher output.
export function adoptUnconfirmedSandbox(parent: ProcessSession, confirm: () => Promise<boolean>) {
  const launcher = new WeakRef(parent);
  const group = adoptSurvivor(parent, { command: "Unconfirmed sandbox cleanup" }, (onExit) => {
    let done = false;
    return {
      async stop(): Promise<StopOutcome> {
        if (!done) {
          if (!(await confirm().catch(() => false))) {
            return {
              status: "uncertain",
              reason: "Stop the original sandbox manually, then retry Stop on this cleanup session",
            };
          }
          done = true;
          unregister();
          const owner = launcher.deref();
          if (owner) {
            owner.cleanupUncertain = false;
          }
          onExit();
        }
        return { status: "stopped" };
      },
    };
  })!;
  const unregister = registerSandboxStop(group.adopted!.stop);
  parent.cleanupUncertain = true;
  group.cleanupUncertain = true;
  const note = `\nSandbox cleanup unconfirmed. Stop the original sandbox manually, then retry Stop on cleanup session ${group.id}.\n`;
  appendOutput(parent, "stderr", note);
  appendOutput(group, "stderr", note);
  return group.adopted!.stop;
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
    let failedScans = 0;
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
      let running = true;
      try {
        running = await probe();
        failedScans = 0;
      } catch {
        // Missing scanner utilities should not schedule container execs forever.
        if (done) {
          return;
        }
        if (++failedScans >= 3) {
          group.cleanupUncertain = true;
          appendOutput(
            group,
            "stderr",
            "\nAutomatic sandbox checks paused after three failed scans. Processes may still be running. Use Stop in Processes or inspect the sandbox manually.\n",
          );
          return;
        }
      }
      if (!running && !stopping) {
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
      async stop(): Promise<StopOutcome> {
        if (done) {
          return { status: "stopped" };
        }
        stopping = true;
        try {
          await terminate();
          finish();
          return { status: "stopped" };
        } catch (error) {
          return {
            status: "uncertain",
            reason: `${sandboxStopFailure(error)}. Retry Stop in the Processes panel. Retry process kill ${group.id} if the process tool is available, or inspect the sandbox and terminate remaining processes manually`,
          };
        } finally {
          stopping = false;
        }
      },
    };
  })!;
  const unregister = registerSandboxStop(group.adopted!.stop);
  return group;
}
