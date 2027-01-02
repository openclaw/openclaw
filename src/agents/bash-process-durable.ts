import { open, rm } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { resolveStateDir } from "../config/paths.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { captureRestartTraceparent } from "../infra/diagnostic-trace-propagation.js";
import { hasErrnoCode } from "../infra/errors.js";
import { createExecRequestOwner } from "../infra/exec-request-context.js";
import type { GatewayRestartResumeWindows } from "../infra/gateway-boot-lifecycle.js";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { readCgroupMemoryUsage, watchHostExecMemory } from "../process/child-memory.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type {
  ManagedRun,
  ReleasedProcess,
  RunExit,
  SpawnInput,
  TargetLaunch,
  TerminationReason,
} from "../process/supervisor/types.js";
import { isCronSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import {
  createDurableProcessStore,
  type DurableProcessRecord,
} from "./bash-durable-process-store.js";
import {
  failRestoringServices,
  finishRestoringServices,
  resetRestoredServices,
} from "./bash-process-control.js";
import { prepareAdoptedDurableProcessNotification } from "./bash-process-durable-notify.js";
import { launchdDurableSupervisor } from "./bash-process-launchd.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  deleteSession,
  listExecSessionsForCancellation,
  resolveProcessCleanupMs,
  setDurableProcessObserver,
  setExitWakeRecorder,
  type ProcessSession,
  waitForExecSession,
} from "./bash-process-registry.js";
import { systemdDurableSupervisor } from "./bash-process-systemd.js";
import { settleHostExecDescendants } from "./bash-tools.exec-descendants.js";
import { captureExecSource, maybeNotifyOnExit } from "./bash-tools.exec-notify.js";
import {
  buildExecExitOutcome,
  buildExecRuntimeErrorOutcome,
  hasExitWake,
} from "./bash-tools.exec-output.js";
import { settleExecProcessExit } from "./bash-tools.exec-settlement.js";
import { resolvePendingMaxOutputChars } from "./bash-tools.shared.js";
import { ensureDurableLogDir, type SpillOwner } from "./sessions/tools/private-temp-file.js";
import { createStreamingBinaryOutputSanitizer } from "./shell-utils.js";

type DurableProcessStore = ReturnType<typeof createDurableProcessStore> & {
  observationSignal?: AbortSignal;
};
let store: DurableProcessStore | undefined;
const supervisor = () =>
  process.platform === "darwin" ? launchdDurableSupervisor : systemdDurableSupervisor;
const readsCancelledByStop = new WeakSet<object>();
const warn = (error?: unknown) => {
  if (error instanceof Error && readsCancelledByStop.has(error)) {
    return;
  }
  logWarn(
    "exec: durable process observation or persistence failed; inspect process status and the systemd user manager or launchd.",
  );
};
const sessions = () => listExecSessionsForCancellation().filter((session) => session.durable);
async function removeDurableRecord(
  record: DurableProcessRecord,
  persistence: ReturnType<typeof createDurableProcessStore>,
) {
  const reclaim = async () => {
    const released = await supervisor().cleanup(record.unitName, {
      assertCurrent: persistence.assertCurrent,
    });
    if (!released) {
      return false;
    }
    await rm(record.logPath, { force: true });
    await persistence.remove(record.id);
    return true;
  };
  if (await reclaim()) {
    return;
  }
  await persistence.upsert({ ...record, notificationSettled: true, cleanupMs: 0 });
  const broker = getSpawnBroker();
  void runInDetachedAsyncContext(async () => {
    for (;;) {
      await delay(30_000, undefined, { ref: false });
      if (store !== persistence || (await runWithSpawnBroker(broker, reclaim))) {
        return;
      }
    }
  }).catch(warn);
}

const periodicReads = new WeakMap<
  ProcessSession,
  { due: number; reads: number; blocked?: boolean; missingPid?: number }
>();

async function observe() {
  for (const session of sessions()) {
    if (session.exited || session.processActivity?.resultSettled) {
      continue;
    }
    const last = periodicReads.get(session);
    const pid = session.pid;
    let missingPid: number | undefined;
    if (last && performance.now() < last.due) {
      if (last.blocked || (pid ? pid === last.missingPid : last.reads >= 3)) {
        continue;
      }
      if (pid) {
        try {
          process.kill(pid, 0);
          continue;
        } catch (error) {
          if (!hasErrnoCode(error, "ESRCH")) {
            continue;
          }
          missingPid = pid;
        }
      }
    }
    const poll = { due: Infinity, reads: (last?.reads ?? 0) + 1, blocked: true, missingPid };
    periodicReads.set(session, poll);
    try {
      await session.durable!.observe();
      poll.blocked = false;
    } catch (error) {
      warn(error);
    } finally {
      poll.due = performance.now() + 5_000;
    }
  }
}

const ordinaryRecords = new WeakMap<ProcessSession, DurableProcessRecord>();
const pendingRestartWakes = new Set<DurableProcessRecord>();
function canWakeRestoredChat(record: DurableProcessRecord): boolean {
  return (
    record.notifyOnExit === true &&
    !record.cancellationRequested &&
    !record.notificationSettled &&
    Boolean(record.agentId && record.sessionKey) &&
    !isCronSessionKey(record.sessionKey) &&
    !(record.kind === "ordinary" && isSubagentSessionKey(record.sessionKey))
  );
}
function isExecNotifyOnExitEnabled(agentId: string): boolean {
  const cfg = getRuntimeConfigSnapshot();
  if (!cfg) {
    return true;
  }
  return (
    (resolveAgentConfig(cfg, agentId)?.tools?.exec?.notifyOnExit ??
      cfg.tools?.exec?.notifyOnExit) !== false
  );
}
const ordinaryWrites = new Map<string, Promise<void>>();
function writeOrdinary(id: string, write: () => Promise<void>) {
  const next = (ordinaryWrites.get(id) ?? Promise.resolve())
    .then(write)
    .catch(() => logWarn("exec: could not record a background command for restart reporting."));
  ordinaryWrites.set(id, next);
  void next.finally(() => {
    if (ordinaryWrites.get(id) === next) {
      ordinaryWrites.delete(id);
    }
  });
}

const ordinaryExitWakeRecorder = {
  backgrounded(session: ProcessSession) {
    const persistence = store;
    if (
      !persistence ||
      session.durable ||
      !hasExitWake(session) ||
      !session.agentId ||
      !session.sessionKey ||
      isIncognitoSessionKey(session.sessionKey)
    ) {
      return;
    }
    const unitName = supervisor().unitName(session.id);
    const record: DurableProcessRecord = {
      kind: "ordinary",
      ...(session.sandboxContainerName ? { sandboxed: true as const } : {}),
      ...(session.mcpTask ? { mcpTask: true as const } : {}),
      id: session.id,
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      scopeKey: session.scopeKey,
      unitName,
      logPath: path.join(resolveStateDir(), "processes", `${unitName}.log`),
      command: "Background exec",
      cwd: session.cwd,
      startedAt: session.startedAt,
      startedByRunId: session.startedByRunId,
      restartTraceparent: captureRestartTraceparent(session.diagnosticTrace),
      cleanupMs: session.cleanupMs,
      maxOutputChars: session.maxOutputChars,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: session.notifyOnExitEmptySuccess,
      execDelivery: session.execDelivery,
      ...captureExecSource(session.notifySessionTarget),
    };
    ordinaryRecords.set(session, record);
    writeOrdinary(session.id, () => persistence.upsert(record));
  },
  exited(session: ProcessSession) {
    const persistence = store;
    const record = ordinaryRecords.get(session);
    if (!persistence || !record) {
      return;
    }
    ordinaryRecords.delete(session);
    writeOrdinary(session.id, () => persistence.remove(record.id));
  },
  hasPendingWake(chat: { agentId: string; sessionKey: string }) {
    if (!store) {
      return false;
    }
    const execNotices = isExecNotifyOnExitEnabled(chat.agentId);
    for (const record of pendingRestartWakes) {
      if (
        record.agentId === chat.agentId &&
        record.sessionKey === chat.sessionKey &&
        (execNotices || record.mcpTask) &&
        canWakeRestoredChat(record)
      ) {
        return true;
      }
    }
    return false;
  },
};

async function settleLostOrdinaryProcess(
  record: DurableProcessRecord,
  crashWindows: GatewayRestartResumeWindows | undefined,
) {
  const session = createProcessSession({
    ...record,
    totalOutputChars: 0,
    pendingStdoutChars: 0,
    pendingStderrChars: 0,
    pendingOutputDropped: false,
    exited: false,
    truncated: false,
    backgrounded: true,
    cursorKeyMode: "normal",
  });
  const startedAt = new Date(record.startedAt).toISOString();
  const crashed = crashWindows?.[record.agentId]?.some(
    (window) => record.startedAt >= window.startedAt && record.startedAt < window.endedAt,
  );
  const stopped = !record.sandboxed && (!crashed || process.platform === "linux");
  appendOutput(
    session,
    "stderr",
    record.mcpTask
      ? `The Gateway restarted while OpenClaw was following the MCP job in background session ${record.id} (started ${startedAt}). OpenClaw has lost track of it, which does not mean that it failed, stopped or was interrupted: the MCP server may still be running it or may have finished it. Its result will not arrive in this conversation. It should be started again only if the user asks for that.\n`
      : stopped
        ? `This background command (started ${startedAt}) was stopped when the Gateway ${crashed ? "restarted unexpectedly" : "shut down"}, so its result will not arrive. If you still need it, check its output and side effects, then run it again.\n`
        : `The Gateway ${crashed ? "restarted unexpectedly" : "restarted"} while this background command (started ${startedAt}) was running. It may still be running, but its result will not wake this conversation. Check its output and side effects before running it again.\n`,
  );
  session.finalizing = true;
  session.notifyOnExit = canWakeRestoredChat(record);
  await waitForAgentDatabasePreparation(record.agentId);
  await prepareAdoptedDurableProcessNotification(session);
  ordinaryRecords.set(session, record);
  addSession(session);
  await settleExecProcessExit({
    session,
    outcome: buildExecExitOutcome({
      exit: {
        reason: "spawn-error",
        exitCode: null,
        exitSignal: null,
        durationMs: Date.now() - record.startedAt,
        stdout: "",
        stderr: "",
        timedOut: false,
        noOutputTimedOut: false,
      },
      aggregated: session.aggregated,
      durationMs: Date.now() - record.startedAt,
      timeoutSec: null,
      processContinuationAvailable: false,
    }),
    notifyOnExit: (target, status) => maybeNotifyOnExit(target, status, false),
    failureOutcome: (error) =>
      buildExecRuntimeErrorOutcome({
        error,
        aggregated: session.aggregated,
        durationMs: Date.now() - record.startedAt,
      }),
  });
  if (record.mcpTask) {
    deleteSession(session.id);
  }
}

export async function initializeDurableProcesses(
  options: {
    observationSignal?: AbortSignal;
    crashWindows?: GatewayRestartResumeWindows;
  } = {},
) {
  if (store) {
    throw new Error("Durable processes already have a Gateway owner");
  }
  const current: DurableProcessStore = Object.assign(
    createDurableProcessStore({
      assertCurrent: () => {
        if (store !== current) {
          throw new Error("Durable process Gateway owner is closed");
        }
      },
    }),
    { observationSignal: options.observationSignal },
  );
  store = current;
  try {
    await restoreDurableProcesses(current, options.crashWindows);
  } catch (error) {
    failRestoringServices(error, options.observationSignal?.aborted);
    throw error;
  }
}

async function restoreDurableProcesses(
  current: DurableProcessStore,
  crashWindows: GatewayRestartResumeWindows | undefined,
) {
  setExitWakeRecorder(ordinaryExitWakeRecorder);
  const records = await current.list();
  const cfg = getRuntimeConfigSnapshot();
  const taskCleanup = records.some((record) => !record.kind && record.startedByTaskRunId)
    ? await import("./subagents/registry/subagent-registry-execution-cleanup.js")
    : undefined;
  const restoredTasks = new Map<string, () => void>();
  const restoredResults: Promise<void>[] = [];
  for (const record of records) {
    if (record.kind === "ordinary") {
      if (canWakeRestoredChat(record)) {
        pendingRestartWakes.add(record);
      }
      void settleLostOrdinaryProcess(record, crashWindows)
        .catch(() => logWarn("exec: could not report a background command the last Gateway lost."))
        .finally(() => {
          pendingRestartWakes.delete(record);
        });
      continue;
    }
    const expired =
      record.notificationSettled &&
      record.endedAt !== undefined &&
      record.endedAt + record.cleanupMs <= Date.now();
    if (canWakeRestoredChat(record)) {
      pendingRestartWakes.add(record);
    }
    const task = record.startedByTaskRunId;
    const finishedOnRestore = record.result !== undefined;
    const restoredResult =
      finishedOnRestore && (task || isSubagentSessionKey(record.sessionKey))
        ? createDeferredCore()
        : undefined;
    const restoreTask = task
      ? taskCleanup?.captureRestoredSubagentProcessTask(task, record)
      : undefined;
    const session = createProcessSession({
      ...record,
      cleanupMs:
        record.cleanupMs ||
        resolveProcessCleanupMs(
          (cfg && resolveAgentConfig(cfg, record.agentId)?.tools?.exec?.cleanupMs) ??
            cfg?.tools?.exec?.cleanupMs,
        ),
      pendingMaxOutputChars: resolvePendingMaxOutputChars(),
      startedByTaskRunId: restoreTask && !finishedOnRestore ? task : undefined,
      taskOwnershipChecked: Boolean(task),
      totalOutputChars: 0,
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      pendingOutputDropped: false,
      exited: false,
      truncated: false,
      backgrounded: !expired,
      independentService: true,
      ...(record.execDelivery?.reportRoute !== undefined ? { replyOnExit: true as const } : {}),
      cleanupUncertain: record.cancellationRequested === true && !record.result,
      cursorKeyMode: "normal",
    });
    if (record.notificationSettled && !record.result && record.notifyOnExit) {
      session.resumesYieldedRun = false;
    }
    const prepareNotification = () => {
      session.notifyOnExit =
        record.notifyOnExit && (!record.notificationSettled || (!session.exited && !record.result));
      return prepareAdoptedDurableProcessNotification(session);
    };
    await prepareNotification();
    const yielded = record.notificationSettled === false;
    if (session.notifySessionTarget && session.resumesYieldedRun === undefined) {
      session.wakeOwners = [
        createExecRequestOwner({
          agentId: record.agentId,
          sessionKey: record.sessionKey,
          sessionId: session.notifySessionTarget.sessionId,
          storePath: session.notifySessionTarget.storePath,
        }),
      ];
    }
    if (yielded && session.notifySessionTarget) {
      session.resumesYieldedRun ??= true;
    }
    const run = bind(session, record, current);
    if (task && restoreTask) {
      restoredTasks.set(task, restoreTask);
    }
    addSession(session);
    if (expired) {
      session.durable!.remove();
    }
    const publishRestoredResult = () => {
      session.startedByTaskRunId = record.startedByTaskRunId;
      restoredResult?.resolve();
    };
    void run
      .wait()
      .then(async (exit) => {
        session.finalizing = true;
        if (finishedOnRestore && restoreTask) {
          session.startedByTaskRunId = record.startedByTaskRunId;
        }
        const outcome = buildExecExitOutcome({
          exit,
          aggregated: session.aggregated,
          durationMs: exit.durationMs,
          timeoutSec: null,
          processContinuationAvailable: true,
        });
        await settleExecProcessExit({
          session,
          outcome: await settleHostExecDescendants(session, run, outcome, []),
          notifyOnExit: async (target, status) => {
            publishRestoredResult();
            await prepareNotification();
            await maybeNotifyOnExit(target, status, false);
          },
          failureOutcome: (error) =>
            buildExecRuntimeErrorOutcome({
              error,
              aggregated: session.aggregated,
              durationMs: exit.durationMs,
            }),
        });
        publishRestoredResult();
      })
      .catch(warn)
      .finally(() => restoredResult?.resolve());
    if (restoredResult) {
      restoredResults.push(restoredResult.promise);
      void session.durable!.observe().catch((error: unknown) => {
        warn(error);
        restoredResult.resolve();
      });
    }
    if (!record.operatorSource || record.operatorSource.kind === "unavailable") {
      session.unitWithoutRequester = record.unitName;
    }
  }
  finishRestoringServices();
  await Promise.all(restoredResults);
  setDurableProcessObserver(observe);
  for (const reconcile of restoredTasks.values()) {
    reconcile();
  }
}

export async function disposeDurableProcesses() {
  setDurableProcessObserver(undefined);
  setExitWakeRecorder(undefined);
  pendingRestartWakes.clear();
  await Promise.all(ordinaryWrites.values());
  await Promise.allSettled(sessions().map((session) => session.durable!.drain()));
  await Promise.all(
    sessions()
      .filter((session) => session.exited || session.processActivity?.resultSettled)
      .map(waitForExecSession),
  );
  store = undefined;
  resetRestoredServices();
}

export async function canStartDurableExecProcess(
  session: Pick<ProcessSession, "agentId" | "sessionKey">,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (
    !store ||
    !session.agentId ||
    !session.sessionKey ||
    isIncognitoSessionKey(session.sessionKey)
  ) {
    return false;
  }
  return supervisor()
    .requireHost(env)
    .then(
      () => true,
      () => false,
    );
}

function durableProcessTitle(session: ProcessSession): string {
  if (session.title && redactToolPayloadText(session.title) === session.title) {
    return session.title;
  }
  const executable =
    /^\s*(?:(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\/)?(bun|deno|go|node|npm|openclaw|pnpm|printf|python3?|ruby|sleep|yarn)(?=\s|$)/u.exec(
      session.command,
    )?.[1];
  return `${executable ?? "Background process"} · ${session.id}`;
}

export async function startDurableExecProcess(
  session: ProcessSession,
  input: SpawnInput,
  notification: {
    notifyOnExit?: boolean;
    notifyOnExitEmptySuccess?: boolean;
    operatorSource?: ProcessSession["operatorSource"];
  } = {},
  spillOwner?: SpillOwner,
): Promise<ManagedRun> {
  if (!store || !session.agentId || !session.sessionKey || input.mode !== "child") {
    throw new Error("Durable process Gateway owner is closed");
  }
  const persistence = store;
  const unitName = supervisor().unitName(session.id);
  const logPath = path.join(await ensureDurableLogDir(spillOwner), `${unitName}.log`);
  const log = await open(logPath, "wx", 0o600);
  await log.close();
  const title = durableProcessTitle(session);
  const source = captureExecSource(session.notifySessionTarget);
  const record: DurableProcessRecord = {
    id: session.id,
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    scopeKey: session.scopeKey,
    unitName,
    logPath,
    title,
    command: "Durable background exec",
    cwd: session.cwd,
    startedAt: session.startedAt,
    startedByRunId: session.startedByRunId,
    startedByTaskRunId: session.startedByTaskRunId,
    cleanupMs: session.cleanupMs,
    maxOutputChars: session.maxOutputChars,
    notifyOnExit: notification.notifyOnExit ?? session.notifyOnExit,
    notifyOnExitEmptySuccess:
      notification.notifyOnExitEmptySuccess ?? session.notifyOnExitEmptySuccess,
    replyOnExit: session.replyOnExit,
    execDelivery: session.execDelivery,
    ...source,
    // A record without this field is from a version that didn't always save who asked.
    operatorSource: notification.operatorSource ??
      source.operatorSource ?? {
        kind: "unavailable",
        reason: "no-source",
      },
  };
  const assertCurrent = () => {
    persistence.assertCurrent();
    input.assertCurrent?.();
    input.beforeSpawn?.();
  };
  await persistence.upsert(record, assertCurrent);
  session.title = title;
  const env = Object.fromEntries(
    Object.entries(input.env ?? {}).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  let status: TargetLaunch = "not-started";
  const initiate = input.initiateSpawn;
  try {
    const { targetLaunch } = await supervisor().launch({
      id: session.id,
      argv: input.argv,
      cwd: input.cwd,
      env,
      logPath,
      timeoutMs: input.timeoutMs,
      confirmTarget: Boolean(input.onTargetLaunch),
      signal: persistence.observationSignal,
      assertCurrent,
      initiateSpawn: input.onTargetLaunch
        ? (launch, settlement) => {
            const submit = () => {
              status = "unconfirmed";
              return launch();
            };
            return initiate ? initiate(submit, settlement) : submit();
          }
        : initiate,
    });
    status = targetLaunch;
  } catch {
    appendOutput(
      session,
      "stderr",
      "Durable launch was not confirmed. Check this process and the systemd user manager or launchd before repeating work.\n",
    );
  }
  input.onTargetLaunch?.(status);
  const run = bind(
    session,
    record,
    persistence,
    input.timeoutMs ? record.startedAt + input.timeoutMs : undefined,
  );
  setDurableProcessObserver(observe);
  return run;
}

function bind(
  session: ProcessSession,
  record: DurableProcessRecord,
  persistence: DurableProcessStore,
  deadlineAtMs?: number,
): ManagedRun {
  const broker = getSpawnBroker();
  const { observationSignal } = persistence;
  const exit = createDeferredCore<RunExit>();
  let evictedBeforeNotification = false;
  let removal: Promise<void> | undefined;
  let pending = Promise.resolve(),
    offset = 0,
    terminal = false,
    stopReason: TerminationReason | undefined;
  let cgroupDirectory: string | undefined;
  let drainedTo = record.readOffset ?? 0;
  let savedRead = `${record.readOffset ?? 0}:${record.readFlushed === true}`;
  let survivors: ReleasedProcess[] = [];
  const decoder = new StringDecoder("utf8"),
    sanitize = createStreamingBinaryOutputSanitizer();
  const enqueue = (work: () => Promise<void>) =>
    (pending = pending.catch(warn).then(() => runWithSpawnBroker(broker, work)));
  const observeUnit = async (signal?: AbortSignal) => {
    if (terminal) {
      return;
    }
    const observed = await racePromiseWithAbortSignal(
      () => supervisor().read(record.unitName, signal),
      signal,
      () => {
        const cancelled = createAbortError(
          "Gateway shutdown interrupted this status check. OpenClaw will check the durable command again after startup.",
        );
        readsCancelledByStop.add(cancelled);
        return cancelled;
      },
    ).catch((error: unknown) => {
      if (!record.result) {
        throw error;
      }
      warn(error);
      return { state: "unavailable" as const };
    });
    const file = await open(record.logPath, "r").catch((error: unknown) => {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    });
    session.logPath = file ? record.logPath : undefined;
    if (file) {
      try {
        const size = (await file.stat()).size,
          start = Math.max(offset, size - session.maxOutputChars * 4);
        session.truncated ||= start > offset;
        session.totalOutputChars += start - offset;
        const bytes = Buffer.alloc(Math.max(0, size - start));
        const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
        offset = start + bytesRead;
        const read = Math.max(0, Math.min(record.readOffset ?? 0, offset) - start);
        if (read > 0) {
          appendOutput(session, "stdout", sanitize(decoder.write(bytes.subarray(0, read))), true);
        }
        appendOutput(session, "stdout", sanitize(decoder.write(bytes.subarray(read, bytesRead))));
      } finally {
        await file.close();
      }
    }
    if (!record.result) {
      if (observed.state === "running") {
        session.pid = observed.pid;
        cgroupDirectory = observed.cgroupDirectory;
        return;
      }
      if (observed.state === "missing" && !stopReason) {
        appendOutput(
          session,
          "stderr",
          "\nDurable process unit is missing; outcome unknown. Check saved output and side effects before repeating work.\n",
        );
      }
      if (observed.state === "exited" && observed.note) {
        appendOutput(session, "stderr", observed.note);
      }
      const result = {
        reason:
          stopReason ?? (observed.state === "exited" ? observed.reason : ("spawn-error" as const)),
        exitCode: observed.state === "exited" ? observed.exitCode : null,
        exitSignal: observed.state === "exited" ? observed.exitSignal : null,
        durationMs:
          (observed.state === "exited" ? observed.durationMs : undefined) ??
          Date.now() - record.startedAt,
      };
      const endedAt = Date.now();
      await persistence.upsert({ ...record, result, endedAt });
      record.result = result;
      record.endedAt = endedAt;
    }
    survivors = (observed.state === "exited" && observed.survivors) || [];
    session.endedAt = record.endedAt;
    appendOutput(
      session,
      "stdout",
      sanitize(decoder.end()),
      record.readFlushed === true && record.readOffset === offset,
    );
    terminal = true;
    session.cleanupUncertain = false;
    stopMemoryWatch();
    exit.resolve({
      ...record.result,
      stdout: "",
      stderr: "",
      timedOut: record.result.reason === "overall-timeout",
      noOutputTimedOut: false,
    });
    if (observed.state !== "unavailable") {
      await supervisor().cleanup(record.unitName, { assertCurrent: persistence.assertCurrent });
    }
  };
  let deferredCleanup: (() => Promise<void>) | undefined;
  const observeStatus = (resumeTaskCleanup?: () => Promise<void>) =>
    enqueue(async () => {
      try {
        await observeUnit(observationSignal);
      } catch (error) {
        if (!terminal) {
          deferredCleanup ??= resumeTaskCleanup;
          throw error;
        }
        if (!resumeTaskCleanup && !deferredCleanup) {
          throw error;
        }
        warn();
      }
      const resume = deferredCleanup;
      deferredCleanup = undefined;
      if (resume && !resumeTaskCleanup) {
        void runWithGatewayDetachedWorkContinuation(resume, "subagents:task-end-processes").catch(
          warn,
        );
      }
    });
  const cancel = (reason: TerminationReason, assertSource?: () => void) => {
    const assertCurrent = () => {
      persistence.assertCurrent();
      assertSource?.();
    };
    return enqueue(async () => {
      if (terminal || record.result) {
        return;
      }
      if (reason === "manual-cancel") {
        record.cancellationRequested = true;
      }
      await persistence.upsert(record, assertCurrent);
      await supervisor().stop(record.unitName, { assertCurrent });
      stopReason ??= reason;
      await observeUnit();
    });
  };
  const stopMemoryWatch = runInDetachedAsyncContext(() =>
    watchHostExecMemory({
      readUsage: async () => {
        if (!cgroupDirectory && !terminal) {
          await observeStatus();
        }
        if (terminal) {
          return { memoryBytes: 0, swapBytes: 0 };
        }
        if (!cgroupDirectory) {
          throw new Error("Durable process cgroup usage is unavailable");
        }
        try {
          return await readCgroupMemoryUsage(cgroupDirectory);
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
          await observeStatus();
          if (terminal) {
            return { memoryBytes: 0, swapBytes: 0 };
          }
          throw error;
        }
      },
      onLimit: () => cancel("memory-limit"),
      onDiagnostic: (text) => appendOutput(session, "stderr", text),
    }),
  );
  const removeRecord = () =>
    (removal ??= exit.promise.then(() => enqueue(() => removeDurableRecord(record, persistence))));
  session.durable = {
    restoredResult: record.result !== undefined,
    observe: observeStatus,
    setTaskRunId: (task) =>
      enqueue(async () => {
        if (!removal && !evictedBeforeNotification) {
          await persistence.upsert({ ...record, startedByTaskRunId: task });
          record.startedByTaskRunId = task;
        }
        session.startedByTaskRunId = task;
      }),
    setWakeRetired: (retired) => {
      pendingRestartWakes.delete(record);
      if (session.exited || removal) {
        return Promise.resolve();
      }
      record.notificationSettled = retired;
      return enqueue(() => persistence.upsert(record));
    },
    cancel: (assertSource) => {
      pendingRestartWakes.delete(record);
      return cancel("manual-cancel", assertSource).catch(() => {
        warn();
        if (!terminal) {
          session.cleanupUncertain = true;
          appendOutput(
            session,
            "stderr",
            "\nOpenClaw could not confirm that this command stopped. It may still be running.\n",
          );
        }
      });
    },
    remove: () => {
      delete session.logPath;
      if (session.exited && !record.notificationSettled) {
        evictedBeforeNotification = true;
      } else {
        pendingRestartWakes.delete(record);
        void removeRecord().catch(warn);
      }
    },
    finalize: () =>
      removal ??
      enqueue(async () => {
        record.notificationSettled = true;
        delete record.sourcePolicy;
        pendingRestartWakes.delete(record);
        await persistence.upsert(record);
      }).then(() => (evictedBeforeNotification ? removeRecord() : undefined)),
    drain: () => {
      stopMemoryWatch();
      return pending;
    },
    markRead: (covering) => {
      const from = covering?.from ?? drainedTo,
        to = offset,
        flushed = terminal;
      drainedTo = offset;
      return {
        from,
        commit: () =>
          void enqueue(async () => {
            if (removal || evictedBeforeNotification) {
              return;
            }
            const readOffset = record.readOffset ?? 0;
            if (from <= readOffset && (to > readOffset || (to === readOffset && flushed))) {
              record.readOffset = to;
              record.readFlushed = flushed || undefined;
            }
            const read = `${record.readOffset ?? 0}:${record.readFlushed === true}`;
            if (read !== savedRead) {
              await persistence.upsert(record);
              savedRead = read;
            }
          }).catch(warn),
      };
    },
  };
  const activity = {
    deadlineAtMs,
    get resultSettled() {
      return terminal;
    },
    lastOutputAtMs: record.startedAt,
  };
  session.processActivity = activity;
  return {
    runId: session.id,
    startedAtMs: record.startedAt,
    activity,
    wait: () => exit.promise,
    releasesOnRootExit: true,
    waitForExtinction: async () => {
      await exit.promise;
      return { status: "released", survivors };
    },
    cancel: (reason = "manual-cancel") => {
      void cancel(reason).catch(warn);
    },
  };
}
