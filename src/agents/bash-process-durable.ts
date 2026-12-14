import { open, rm } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { resolveStateDir } from "../config/paths.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { hasErrnoCode } from "../infra/errors.js";
import type { GatewayRestartResumeWindows } from "../infra/gateway-boot-lifecycle.js";
import { logWarn } from "../logger.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { readCgroupMemoryUsage, watchHostExecMemory } from "../process/child-memory.js";
import { getSpawnBroker, runWithSpawnBroker } from "../process/spawn-broker/context.js";
import type {
  ManagedRun,
  ReleasedProcess,
  RunExit,
  SpawnInput,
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
import { prepareAdoptedDurableProcessNotification } from "./bash-process-durable-notify.js";
import { launchdDurableSupervisor } from "./bash-process-launchd.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  listExecSessionsForCancellation,
  setDurableProcessObserver,
  setExitWakeRecorder,
  type ProcessSession,
  waitForExecSession,
} from "./bash-process-registry.js";
import { systemdDurableSupervisor } from "./bash-process-systemd.js";
import { settleHostExecDescendants } from "./bash-tools.exec-descendants.js";
import { captureExecRequesterSource, maybeNotifyOnExit } from "./bash-tools.exec-notify.js";
import {
  buildExecExitOutcome,
  buildExecRuntimeErrorOutcome,
  hasExitWake,
} from "./bash-tools.exec-output.js";
import { settleExecProcessExit } from "./bash-tools.exec-settlement.js";
import { ensureDurableLogDir, type SpillOwner } from "./sessions/tools/private-temp-file.js";
import { createStreamingBinaryOutputSanitizer } from "./shell-utils.js";

type DurableProcessStore = ReturnType<typeof createDurableProcessStore> & {
  observationSignal?: AbortSignal;
};
let store: DurableProcessStore | undefined;
// Linux user services and macOS launchd jobs supervise behind the same operations.
const supervisor = () =>
  process.platform === "darwin" ? launchdDurableSupervisor : systemdDurableSupervisor;
const warn = () =>
  logWarn(
    "exec: durable process observation or persistence failed; inspect process status and the systemd user manager or launchd.",
  );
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
  // Startup retries expired records without restoring the cleared root or waking its session.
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
async function observe() {
  for (const session of sessions()) {
    await session.durable!.observe().catch(warn);
  }
}

const ordinaryRecords = new WeakMap<ProcessSession, DurableProcessRecord>();
// Restored records that can still wake their chat after restart (lost ordinary commands awaiting
// agent-DB readiness, or adopted durable commands whose exit wake has not yet settled).
const pendingRestartWakes = new Set<DurableProcessRecord>();
function canWakeRestoredChat(record: DurableProcessRecord): boolean {
  return (
    record.notifyOnExit === true &&
    !record.cancellationRequested &&
    !record.notificationSettled &&
    Boolean(record.agentId && record.sessionKey) &&
    // A cron run's yield resume lives in its executor, which the restart ended.
    !isCronSessionKey(record.sessionKey) &&
    // A worker whose command the restart lost resumes from its restart marker instead.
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
// Writes per ordinary process stay ordered: an exit never lands before its own arm record.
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

/** Best effort: a wake-armed ordinary process leaves a row only while it runs. */
const ordinaryExitWakeRecorder = {
  backgrounded(session: ProcessSession) {
    const persistence = store;
    if (
      !persistence ||
      session.durable ||
      !hasExitWake(session) ||
      !session.agentId ||
      !session.sessionKey ||
      // Incognito state stays in memory; it never reaches shared storage.
      isIncognitoSessionKey(session.sessionKey)
    ) {
      return;
    }
    const unitName = supervisor().unitName(session.id);
    const record: DurableProcessRecord = {
      kind: "ordinary",
      ...(session.sandboxContainerName ? { sandboxed: true as const } : {}),
      id: session.id,
      agentId: session.agentId,
      sessionKey: session.sessionKey,
      scopeKey: session.scopeKey,
      // An older reader finds no unit and records the process as lost, which stays true.
      unitName,
      logPath: path.join(resolveStateDir(), "processes", `${unitName}.log`),
      // Arguments may contain credentials; the transcript keeps the command.
      command: "Background exec",
      cwd: session.cwd,
      startedAt: session.startedAt,
      startedByRunId: session.startedByRunId,
      cleanupMs: session.cleanupMs,
      maxOutputChars: session.maxOutputChars,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: session.notifyOnExitEmptySuccess,
      // The lost-process notice wakes the chat as the requester who started the command.
      operatorSource: captureExecRequesterSource(session.notifySessionTarget),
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
    if (!store || !isExecNotifyOnExitEnabled(chat.agentId)) {
      return false;
    }
    for (const record of pendingRestartWakes) {
      if (
        record.agentId === chat.agentId &&
        record.sessionKey === chat.sessionKey &&
        canWakeRestoredChat(record)
      ) {
        return true;
      }
    }
    return false;
  },
};

/** Report a wake-armed ordinary process the last Gateway lost; never adopt or rerun it. */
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
  // The boot owner records each unclean Gateway lifetime; outside one, shutdown stopped it.
  const crashed = crashWindows?.[record.agentId]?.some(
    (window) => record.startedAt >= window.startedAt && record.startedAt < window.endedAt,
  );
  // Measured: shutdown stops Gateway-host commands, and Linux stops them when the Gateway
  // dies; a killed macOS Gateway can leave one running, and a sandbox's fate is unobserved.
  const stopped = !record.sandboxed && (!crashed || process.platform === "linux");
  appendOutput(
    session,
    "stderr",
    stopped
      ? `This background command (started ${startedAt}) was stopped when the Gateway ${crashed ? "restarted unexpectedly" : "shut down"}, so its result will not arrive. If you still need it, check its output and side effects, then run it again.\n`
      : `The Gateway ${crashed ? "restarted unexpectedly" : "restarted"} while this background command (started ${startedAt}) was running. It may still be running, but its result will not wake this conversation. Check its output and side effects before running it again.\n`,
  );
  session.finalizing = true;
  session.notifyOnExit = canWakeRestoredChat(record);
  // After a crash, agent database preparation finishes after the listener binds.
  await waitForAgentDatabasePreparation(record.agentId);
  // Eligibility and authority are rechecked against the current session, as for durable outcomes.
  await prepareAdoptedDurableProcessNotification(session);
  // The registry's exit hook deletes the row once the notice settles.
  ordinaryRecords.set(session, record);
  addSession(session);
  await settleExecProcessExit({
    session,
    outcome: buildExecExitOutcome({
      // Report a lost outcome, never the shutdown's own stop, which would suppress the wake.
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
}

/** Restore registry entries, never a second process manager; exits admit saved requesters again. */
export async function initializeDurableProcesses(
  options: {
    observationSignal?: AbortSignal;
    /** Unclean Gateway lifetimes per agent, from the boot lifecycle owner. */
    crashWindows?: GatewayRestartResumeWindows;
  } = {},
) {
  if (store) {
    throw new Error("Durable processes already have a Gateway owner");
  }
  const current: DurableProcessStore = Object.assign(
    createDurableProcessStore({
      assertCurrent: () => {
        // Accepted terminal writes retain this owner through the shutdown join.
        if (store !== current) {
          throw new Error("Durable process Gateway owner is closed");
        }
      },
    }),
    { observationSignal: options.observationSignal },
  );
  store = current;
  setExitWakeRecorder(ordinaryExitWakeRecorder);
  for (const record of await current.list()) {
    if (record.kind === "ordinary") {
      if (canWakeRestoredChat(record)) {
        pendingRestartWakes.add(record);
      }
      // Reporting waits for agent readiness; durable adoption must not wait behind it.
      // A failed report keeps the row, so the next start reports it again.
      void settleLostOrdinaryProcess(record, options.crashWindows)
        .catch(() => logWarn("exec: could not report a background command the last Gateway lost."))
        .finally(() => {
          pendingRestartWakes.delete(record);
        });
      continue;
    }
    if (
      record.notificationSettled &&
      record.endedAt !== undefined &&
      record.endedAt + record.cleanupMs <= Date.now()
    ) {
      // Release a job retained for what its command left running; keep the row if that fails.
      // Unit queries stay off the startup path.
      void removeDurableRecord(record, current).catch(warn);
      continue;
    }
    if (canWakeRestoredChat(record)) {
      pendingRestartWakes.add(record);
    }
    const session = createProcessSession({
      ...record,
      totalOutputChars: 0,
      pendingStdoutChars: 0,
      pendingStderrChars: 0,
      pendingOutputDropped: false,
      exited: false,
      truncated: false,
      backgrounded: true,
      // Only `background: true` services launch durable, so an adopted unit still counts
      // against the service limits.
      independentService: true,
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
    const run = bind(session, record, current);
    addSession(session);
    void run
      .wait()
      .then(async (exit) => {
        session.finalizing = true;
        const outcome = buildExecExitOutcome({
          exit,
          aggregated: session.aggregated,
          durationMs: exit.durationMs,
          timeoutSec: null,
          processContinuationAvailable: true,
        });
        await settleExecProcessExit({
          session,
          // What the command left running becomes ordinary background sessions, named here.
          outcome: await settleHostExecDescendants(session, run, outcome, []),
          notifyOnExit: async (target, status) => {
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
      })
      .catch(warn);
  }
  setDurableProcessObserver(observe);
  // Unit queries belong to the existing observation cadence, not Gateway startup.
}

/** Join accepted bookkeeping; the user manager keeps running the physical tree. */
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
}

/**
 * The one durable eligibility rule: a Gateway owner, a stored chat session and a host service
 * manager that can run the unit. Anything else runs as ordinary background exec.
 */
export async function canStartDurableExecProcess(
  session: ProcessSession,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (
    !store ||
    !session.agentId ||
    !session.sessionKey ||
    // Incognito state stays in memory; a durable row would reach shared storage.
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
  notification: { notifyOnExit?: boolean; notifyOnExitEmptySuccess?: boolean } = {},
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
  const record: DurableProcessRecord = {
    id: session.id,
    agentId: session.agentId,
    sessionKey: session.sessionKey,
    scopeKey: session.scopeKey,
    unitName,
    logPath,
    title,
    // Arguments may contain credentials. Only the live registry retains the command.
    command: "Durable background exec",
    cwd: session.cwd,
    startedAt: session.startedAt,
    startedByRunId: session.startedByRunId,
    cleanupMs: session.cleanupMs,
    maxOutputChars: session.maxOutputChars,
    notifyOnExit: notification.notifyOnExit ?? session.notifyOnExit,
    notifyOnExitEmptySuccess:
      notification.notifyOnExitEmptySuccess ?? session.notifyOnExitEmptySuccess,
    // The exit after a restart wakes the chat as the requester who started the command.
    operatorSource: captureExecRequesterSource(session.notifySessionTarget),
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
  try {
    await supervisor().launch({
      id: session.id,
      argv: input.argv,
      cwd: input.cwd,
      env,
      logPath,
      timeoutMs: input.timeoutMs,
      assertCurrent,
      initiateSpawn: input.initiateSpawn,
    });
  } catch {
    // A failed D-Bus client cannot prove the unit was never accepted. Reconcile the
    // persisted identity; never retry potentially live work as another process.
    appendOutput(
      session,
      "stderr",
      "Durable launch was not confirmed. Check this process and the systemd user manager or launchd before repeating work.\n",
    );
  }
  // The unit enforces the timeout; the deadline also bounds a one-shot run's yield on it.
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
  // Processes the command left running when it exited; they become ordinary background
  // sessions (process list, kill, session reset and Gateway stop end them).
  let survivors: ReleasedProcess[] = [];
  const decoder = new StringDecoder("utf8"),
    sanitize = createStreamingBinaryOutputSanitizer();
  // Observation timers detach request context; retain only the process transport owner.
  const enqueue = (work: () => Promise<void>) =>
    (pending = pending.catch(warn).then(() => runWithSpawnBroker(broker, work)));
  const observeUnit = async (signal?: AbortSignal) => {
    if (terminal) {
      return;
    }
    const observed = record.result
      ? { state: "missing" as const }
      : await racePromiseWithAbortSignal(
          () => supervisor().read(record.unitName, signal),
          signal,
          () =>
            createAbortError(
              "Gateway shutdown interrupted this status check. OpenClaw will check the durable command again after startup.",
            ),
        );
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
        appendOutput(session, "stdout", sanitize(decoder.write(bytes.subarray(0, bytesRead))));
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
      // Accepted edge case: when they cannot be listed, they keep running untracked.
      survivors = (observed.state === "exited" && observed.survivors) || [];
      const result = {
        reason:
          stopReason ?? (observed.state === "exited" ? observed.reason : ("spawn-error" as const)),
        exitCode: observed.state === "exited" ? observed.exitCode : null,
        exitSignal: observed.state === "exited" ? observed.exitSignal : null,
        // A supervisor-measured duration excludes time the outcome waited for this Gateway.
        durationMs:
          (observed.state === "exited" ? observed.durationMs : undefined) ??
          Date.now() - record.startedAt,
      };
      const endedAt = Date.now();
      await persistence.upsert({ ...record, result, endedAt });
      record.result = result;
      record.endedAt = endedAt;
    }
    session.endedAt = record.endedAt;
    appendOutput(session, "stdout", sanitize(decoder.end()));
    terminal = true;
    stopMemoryWatch();
    exit.resolve({
      ...record.result,
      stdout: "",
      stderr: "",
      timedOut: record.result.reason === "overall-timeout",
      noOutputTimedOut: false,
    });
    // The recorded result comes first; release never waits for what the command left
    // running, and a job that still holds it is released at retention end or restart.
    await supervisor().cleanup(record.unitName, { assertCurrent: persistence.assertCurrent });
  };
  const observeStatus = () => enqueue(() => observeUnit(observationSignal));
  const cancel = (reason: TerminationReason, assertSource?: () => void) => {
    const assertCurrent = () => {
      persistence.assertCurrent();
      assertSource?.();
    };
    return enqueue(async () => {
      if (terminal) {
        return;
      }
      if (reason === "manual-cancel") {
        record.cancellationRequested = true;
      }
      await persistence.upsert(record, assertCurrent);
      await supervisor().stop(record.unitName, { assertCurrent });
      stopReason ??= reason;
      // An accepted Stop owns terminal settlement even when status polls are retired.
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
          // The retained unit may have finished between the observation and sample.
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
    observe: observeStatus,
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
      void cancel("manual-cancel", assertSource).catch(warn);
    },
    remove: () => {
      delete session.logPath;
      // Removing running work waits for its exit. Evicting a finished result must also
      // keep the restart record until the notification is stored or suppressed.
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
        pendingRestartWakes.delete(record);
        await persistence.upsert(record);
      }).then(() => (evictedBeforeNotification ? removeRecord() : undefined)),
    drain: () => {
      stopMemoryWatch();
      return pending;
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
    // Exec settlement hands these to the leftover-session owner, as for ordinary exec.
    waitForExtinction: async () => {
      await exit.promise;
      return { status: "released", survivors };
    },
    cancel: (reason = "manual-cancel") => {
      void cancel(reason).catch(warn);
    },
  };
}
