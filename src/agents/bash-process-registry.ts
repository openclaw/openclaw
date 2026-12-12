/**
 * In-memory registry for bash exec sessions.
 * Tracks running/backgrounded sessions, bounded pending output, finished
 * session retention, and process cleanup for reconnect/poll flows.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import {
  readExecRequestOwners,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import type {
  ManagedRunStdin,
  ProcessRunActivity,
  ProcessExtinctionResult,
  ReleasedProcess,
  TerminationReason,
} from "../process/supervisor/types.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { notifyListeners } from "../shared/listeners.js";
import { encodeOwnedBuffer } from "../shared/owned-buffer.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import {
  finishPendingReplay,
  type PendingStreams,
  ProcessOutput,
  renderPendingOutput,
} from "./bash-process-output.js";
import { hasExitWake } from "./bash-tools.exec-output.js";
import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import type { PrivateTempFileStream } from "./sessions/tools/private-temp-file.js";

export { tail } from "./bash-process-output.js";

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MIN_JOB_TTL_MS = 60 * 1000; // 1 minute
const MAX_JOB_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
const DEFAULT_PENDING_OUTPUT_CHARS = 30_000;
const MAX_FINISHED_SESSION_COUNT = 50;
const MAX_FINISHED_SESSION_OUTPUT_CHARS = 2_000_000;

function clampTtl(value: number | undefined) {
  return clampWithDefault(value, DEFAULT_JOB_TTL_MS, MIN_JOB_TTL_MS, MAX_JOB_TTL_MS);
}

const defaultJobTtlMs = clampTtl(readEnvInt("OPENCLAW_BASH_JOB_TTL_MS", "PI_BASH_JOB_TTL_MS"));

/** Resolves the retention duration captured by one admitted exec process. */
export function resolveProcessCleanupMs(value?: number): number {
  return value === undefined ? defaultJobTtlMs : clampTtl(value);
}

/** Lifecycle status recorded for background process sessions. */
type ProcessStatus = "running" | "completed" | "failed" | "killed";

/** Removes one queued notify-on-exit event, if it is still pending. */
type NotifyOnExitRemoval = () => boolean;

type PollOutput = { output: string; outputDropped: boolean };

type PendingPollDelivery = PollOutput & {
  scope: object;
  /** Keep stream identity while live; freeze the combined alternative on exit. */
  recovery?: PendingStreams | PollOutput;
};

/** One process record from execution through completed retention. */
export interface ProcessSession {
  id: string;
  command: string;
  title?: string;
  scopeKey?: string;
  sessionKey?: string;
  /** Runtime selected by the sandbox owner, including detached command cleanup. */
  sandboxContainerName?: string;
  /** Admission-owned duration; another agent's tools cannot change this result's lifetime. */
  readonly cleanupMs: number;
  /** Agent owner frozen when the exec process starts. */
  agentId?: string;
  /** Systemd hosts the tree; the registry still owns observation and retention. */
  durable?: {
    observe: () => Promise<void>;
    cancel: (assertCurrent?: () => void) => void;
    remove: () => void;
    finalize: () => Promise<void>;
    drain: () => Promise<void>;
  };
  /** Run whose exec call started this process. A provenance fact for plugins; it routes nothing. */
  startedByRunId?: string;
  /** Start-time routing policy for detached exec system events. */
  eventRouting?: EventSessionRoutingPolicy;
  notifyDeliveryContext?: DeliveryContext;
  notifySessionTarget?: SessionEventTarget;
  /** A restored process's saved requester; its exit wakes the chat as them, admitted again. */
  operatorSource?: QueuedOperatorRecoverySource;
  /** One-shot run (hidden subagent, cron run): the exit continues it only after sessions_yield. */
  exitWakeAfterYield?: true;
  /** sessions_yield awaits this command, so its exit resumes the yielded origin run. */
  resumesYieldedRun?: true;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  exitNotified?: boolean;
  /** Set only after a terminal poll result is delivered or persisted. */
  terminalPollObserved?: boolean;
  notifyOnExitRemoval?: NotifyOnExitRemoval;
  // Deprecated declaration-closure compatibility only; runtime never uses this.
  // ProcessSupervisor owns raw processes. Remove when the public Plugin SDK closure no
  // longer reaches registry types, or at the next compatible boundary change.
  child?: ChildProcessWithoutNullStreams;
  /** Retain the exact process producer while backend finalization is pending. */
  processActivity?: ProcessRunActivity;
  stdin?: ManagedRunStdin;
  pid?: number;
  startedAt: number;
  /** Set only on admission to completed retention; survives index removal. */
  endedAt?: number;
  expiresAt?: number;
  cwd?: string;
  maxOutputChars: number;
  pendingMaxOutputChars?: number;
  totalOutputChars: number;
  /** Live chunks become frozen text at completion, releasing the chunk graph. */
  pendingOutput: PendingStreams | string;
  pendingStdoutChars: number;
  pendingStderrChars: number;
  /** Output was dropped from the pending poll buffers since their last drain. */
  pendingOutputDropped: boolean;
  /** Output prepared for a poll but not yet attached to the agent transcript. */
  pendingPollDelivery?: PendingPollDelivery;
  output: ProcessOutput;
  /** Every output chunk in order, beyond the in-memory caps; kept only when the agent needs it. */
  outputFile?: PrivateTempFileStream;
  /** Existing supervisor log, while the durable process record retains it. */
  logPath?: string;
  readonly aggregated: string;
  readonly tail: string;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  exitReason?: TerminationReason;
  /** Explicit process/task stop intent; the terminal reason still owns confirmation. */
  cancellationRequested?: boolean;
  requestCancelled?: boolean;
  cleanupUncertain?: boolean;
  /** Cleanup failure prevents an intentional stop from being treated as successful observation. */
  finalizationFailed?: boolean;
  /** Preserve the lifecycle owner's verdict for polls that captured the running session. */
  terminalStatus?: Exclude<ProcessStatus, "running">;
  noOutputTimedOut?: boolean;
  exited: boolean;
  /** Process exit observed; backend cleanup still owns the terminal transition. */
  finalizing?: boolean;
  truncated: boolean;
  backgrounded: boolean;
  /** Explicit `background: true` service. */
  independentService?: true;
  /** An explicit service outlives ordinary Stop, but not its initiating person's access. */
  accessLossOwners?: readonly ExecRequestOwner[];
  requestCleanup?: {
    readonly active: boolean;
    readonly uncertain?: boolean;
    readonly extinction: Promise<ProcessExtinctionResult>;
    stop: () => Promise<{ status: "stopped" } | { status: "uncertain"; reason: string }>;
    release: () => Promise<ReleasedProcess[] | undefined>;
    stopTarget: (
      target: ReleasedProcess,
    ) => Promise<{ status: "stopped" } | { status: "uncertain"; reason: string }>;
  };
  /** A process a completed command left running, tracked by identity instead of a run. */
  adopted?: {
    stop: () => Promise<{ status: "stopped" } | { status: "uncertain"; reason: string }>;
  };
  /** PTY cursor key mode: unknown until a PTY reports smkx/rmkx. */
  cursorKeyMode: "unknown" | "normal" | "application";
  /** Undefined for pipes; a terminal starts with bracketed paste disabled. */
  bracketedPasteEnabled?: boolean;
}

/** Creates one output owner; string views are materialized only by readers. */
export function createProcessSession(
  params: Omit<ProcessSession, "output" | "aggregated" | "tail" | "pendingOutput">,
): ProcessSession {
  const output = new ProcessOutput();
  return {
    ...params,
    output,
    pendingOutput: { stdout: new ProcessOutput(), stderr: new ProcessOutput() },
    get aggregated() {
      return output.text();
    },
    get tail() {
      return output.text(2000);
    },
  };
}

const pollWaiters = new WeakMap<ProcessSession, Set<() => void>>();
const runningSessions = new Map<string, ProcessSession>();
const finishedSessions = new Map<string, ProcessSession & { endedAt: number; expiresAt: number }>();
// Display uses start chronology; retained records are evicted in completion order.
let processSessionStartOrders = new WeakMap<object, number>();
let nextProcessSessionStartOrder = 0;
// The digest can match a terminal reader, but cannot be used as the notification destination.
const processInstances = new WeakMap<ProcessSession, { id: string; ownerDigest?: string }>();
// Promotion stays live when process removal clears its presentation state.
export type ExecSessionForCancellation = Pick<
  ProcessSession,
  | "id"
  | "scopeKey"
  | "sessionKey"
  | "agentId"
  | "startedAt"
  | "sandboxContainerName"
  | "exited"
  | "finalizing"
  | "finalizationFailed"
  | "cleanupUncertain"
  | "requestCancelled"
  | "requestCleanup"
  | "adopted"
  | "durable"
  | "independentService"
  | "accessLossOwners"
  | "notifyOnExitRemoval"
  | "backgrounded"
  | "processActivity"
  | "cancellationRequested"
  | "terminalPollObserved"
>;
const activeExecSessions = new Map<
  string,
  { session: ProcessSession | ExecSessionForCancellation; promoted: boolean; settled?: Deferred }
>();
let finishedSessionOutputChars = 0;

let sweeper: NodeJS.Timeout | null = null;
let sweeperDueAt = 0;
let observeDurableProcesses: (() => Promise<void>) | undefined;

/** Reuse the retention timer for bounded durable-unit observation. */
export function setDurableProcessObserver(observer: (() => Promise<void>) | undefined) {
  observeDurableProcesses = observer;
  scheduleSweeper();
}

type ExitWakeRecorder = {
  backgrounded: (session: ProcessSession) => void;
  exited: (session: ProcessSession) => void;
  hasPendingWake?: (chat: { agentId: string; sessionKey: string }) => boolean;
};
let exitWakeRecorder: ExitWakeRecorder | undefined;

/** The Gateway's durable store records wake-armed ordinary processes so a restart can report them. */
export function setExitWakeRecorder(recorder: ExitWakeRecorder | undefined) {
  exitWakeRecorder = recorder;
}

/** True while a restored durable or lost ordinary background exec still owes this chat a wake. */
function hasPendingExitWake(chat: { agentId: string; sessionKey: string }): boolean {
  return exitWakeRecorder?.hasPendingWake?.(chat) === true;
}

/** A chat is its agent plus session key; a raw key such as `global` is shared across agents. */
type ExecChat = { agentId: string; sessionKey: string };
const execChatKey = (chat: ExecChat) => `${chat.agentId}\0${chat.sessionKey}`;
const processChat = (session: ProcessSession) =>
  session.sessionKey && session.agentId
    ? execChatKey({ agentId: session.agentId, sessionKey: session.sessionKey })
    : undefined;

/** Running commands this chat started, from any of its runs. */
export function listChatRunningSessions(chat: ExecChat): ProcessSession[] {
  const key = execChatKey(chat);
  return listRunningSessions().filter((session) => processChat(session) === key);
}

/**
 * Wake-armed running commands of this chat; each one's deadline bounds a yield on it. The chat
 * owns its commands, so a later run awaits commands an earlier run started.
 */
export function listYieldAwaitableExecs(chat: ExecChat | undefined): ProcessSession[] {
  if (!chat?.sessionKey) {
    return [];
  }
  return listChatRunningSessions(chat).filter(
    (session) => !session.cancellationRequested && hasExitWake(session),
  );
}

/** The notification owner keeps a wake alive through finalization; the owed row covers the rest. */
export function hasExecYieldWake(chat: ExecChat): boolean {
  if (hasPendingExitWake(chat) || listYieldAwaitableExecs(chat).length > 0) {
    return true;
  }
  const key = execChatKey(chat);
  return listFinishedSessions().some(
    (session) => session.finalizing && session.resumesYieldedRun && processChat(session) === key,
  );
}
type ProcessChange = { sessionKey: string; agentId?: string };
const changeListeners = new Set<(target: ProcessChange) => void>();
const pendingChanges = new Map<string, Set<string | undefined>>();
let changeTimer: NodeJS.Timeout | undefined;

/** Process observation is independent of the creating turn's lifetime. */
export function onBackgroundProcessesChanged(listener: (target: ProcessChange) => void) {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
    if (changeListeners.size === 0) {
      clearTimeout(changeTimer);
      changeTimer = undefined;
      pendingChanges.clear();
    }
  };
}

function queueProcessChange(session: Pick<ProcessSession, "scopeKey" | "sessionKey" | "agentId">) {
  const sessionKey = session.scopeKey ?? session.sessionKey;
  if (!sessionKey || changeListeners.size === 0) {
    return;
  }
  const agents = pendingChanges.get(sessionKey);
  if (agents) {
    agents.add(session.agentId);
  } else {
    pendingChanges.set(sessionKey, new Set([session.agentId]));
  }
  // Bound chatty output to the former five-second polling cadence. Later writes
  // never postpone the signal, and no command text or output crosses this bus.
  changeTimer ??= runInDetachedAsyncContext(() =>
    setTimeout(() => {
      changeTimer = undefined;
      const changes = [...pendingChanges];
      pendingChanges.clear();
      for (const [changedSessionKey, agentIds] of changes) {
        for (const agentId of agentIds) {
          notifyListeners(changeListeners, { sessionKey: changedSessionKey, agentId });
        }
      }
    }, 5_000).unref(),
  );
}

/** Mark the command as a continuation of a yielded chat, not just detached work. */
export function markProcessAwaitedByYield(session: ProcessSession) {
  if (!session.resumesYieldedRun) {
    session.resumesYieldedRun = true;
    queueProcessChange(session);
  }
}

/** Return whether a process session id is live, retained, or reserved for notification. */
export function isProcessSessionIdTaken(id: string): boolean {
  return runningSessions.has(id) || finishedSessions.has(id) || activeExecSessions.has(id);
}

/** Adds a running session; retention starts only after background completion. */
export function addSession(session: ProcessSession) {
  processSessionStartOrders.set(session, nextProcessSessionStartOrder++);
  processInstances.set(session, {
    id: randomUUID(),
    ownerDigest: session.sessionKey ? sha256Hex(session.sessionKey) : undefined,
  });
  runningSessions.set(session.id, session);
  activeExecSessions.set(session.id, { session, promoted: session.backgrounded });
  if (session.backgrounded) {
    queueProcessChange(session);
  }
  if (session.durable) {
    scheduleSweeper();
  }
}

/** Sorts registered process records newest-first, including same-millisecond starts. */
export function compareProcessSessionStartOrder(
  left: { startedAt: number },
  right: { startedAt: number },
): number {
  return (
    right.startedAt - left.startedAt ||
    processSessionStartOrders.get(right)! - processSessionStartOrders.get(left)!
  );
}

/** Stable while this exact process is retained, including after its friendly ID is reused. */
export function processSessionInstanceId(session: ProcessSession): string {
  const id = processInstances.get(session)?.id;
  if (!id) {
    throw new Error("Process is not registered");
  }
  return id;
}

/** Returns a running session by id. */
export function getSession(id: string) {
  return runningSessions.get(id);
}

/** Returns a retained finished background session by id. */
export function getFinishedSession(id: string) {
  return finishedSessions.get(id);
}

function deleteFinishedSession(id: string): boolean {
  const session = finishedSessions.get(id);
  if (!session) {
    return false;
  }
  finishedSessions.delete(id);
  finishedSessionOutputChars -= session.output.length;
  session.durable?.remove();
  queueProcessChange(session);
  return true;
}

/** Removes visible session records without changing live-process activity. */
export function deleteSession(id: string) {
  const session = runningSessions.get(id);
  runningSessions.delete(id);
  session?.durable?.remove();
  if (session && (session.backgrounded || activeExecSessions.get(id)?.promoted)) {
    queueProcessChange(session);
  }
  deleteFinishedSession(id);
  scheduleSweeper();
}

/** Removes completed process records belonging to retired session identities. */
export function clearFinishedSessionsForScopes(scopeKeys: Iterable<string>): void {
  const retiredScopes = new Set<string>();
  for (const scopeKey of scopeKeys) {
    const normalizedScope = scopeKey.trim();
    if (normalizedScope) {
      retiredScopes.add(normalizedScope);
    }
  }
  if (retiredScopes.size === 0) {
    return;
  }
  for (const [id, session] of finishedSessions) {
    if (session.scopeKey && retiredScopes.has(session.scopeKey)) {
      deleteFinishedSession(id);
    }
  }
  scheduleSweeper();
}

function pendingStreamCap(session: ProcessSession) {
  return Math.min(
    session.pendingMaxOutputChars ?? DEFAULT_PENDING_OUTPUT_CHARS,
    session.maxOutputChars,
  );
}

/** Appends process output while enforcing aggregate and pending-output caps. */
export function appendOutput(session: ProcessSession, stream: "stdout" | "stderr", chunk: string) {
  if (!chunk || typeof session.pendingOutput === "string") {
    return;
  }
  // Own only the retained suffix; producer strings may borrow a large callback.
  const ownedChunk = {
    order: session.totalOutputChars,
    text: encodeOwnedBuffer(
      sliceUtf16Safe(chunk, Math.max(0, chunk.length - session.maxOutputChars)),
      "utf16le",
    ),
  };
  const pending = session.pendingOutput[stream];
  pending.append(ownedChunk, pendingStreamCap(session), chunk.length);
  const pendingChars = pending.length;
  if (pending.dropped) {
    session.truncated = true;
    session.pendingOutputDropped = true;
  }
  if (stream === "stdout") {
    session.pendingStdoutChars = pendingChars;
  } else {
    session.pendingStderrChars = pendingChars;
  }
  session.totalOutputChars += chunk.length;
  session.outputFile?.write(chunk);
  session.output.append(ownedChunk, session.maxOutputChars, chunk.length);
  session.truncated ||= session.output.dropped;
  wakeSessionPolls(session);
  if (session.backgrounded) {
    queueProcessChange(session);
  }
}

/** Drains pending chunks in producer callback order for a process poll. */
function drainSession(session: ProcessSession) {
  const pending = session.pendingOutput;
  const output = typeof pending === "string" ? pending : renderPendingOutput(pending);
  const outputDropped = session.pendingOutputDropped;
  // Draining a terminal record must not reopen it to late producer callbacks.
  session.pendingOutput =
    typeof pending === "string" ? "" : { stdout: new ProcessOutput(), stderr: new ProcessOutput() };
  session.pendingStdoutChars = 0;
  session.pendingStderrChars = 0;
  session.pendingOutputDropped = false;
  return { output, outputDropped };
}

/** Stages one poll result until the agent transcript acknowledges its attachment. */
export function prepareSessionPoll(session: ProcessSession, scope: object | undefined) {
  let delivery = session.pendingPollDelivery;
  if (!scope) {
    // Direct readers drain only fresh bytes, not an outstanding transcript delivery.
    if (delivery && typeof session.pendingOutput === "string") {
      delivery.recovery = undefined;
    }
    return { ...drainSession(session), acknowledge() {} };
  }
  if (delivery) {
    // The first retry claims the staged bytes for its turn. Parallel siblings then
    // observe that scope and cannot duplicate the recovery result.
    if (delivery.scope === scope) {
      return { output: "", outputDropped: false, acknowledge() {} };
    }
    delivery.scope = scope;
    const recovery = delivery.recovery;
    if (recovery && "output" in recovery) {
      // Only the retry can claim both windows. A late running receipt still owns just its bytes.
      delivery.recovery = undefined;
      drainSession(session);
      session.truncated ||= recovery.outputDropped;
      delivery = { ...recovery, scope };
      session.pendingPollDelivery = delivery;
    }
  } else {
    const pending = session.pendingOutput;
    const drained = drainSession(session);
    if (drained.output.length === 0 && !drained.outputDropped) {
      return { ...drained, acknowledge() {} };
    }
    delivery = { ...drained, scope, recovery: typeof pending === "string" ? undefined : pending };
    session.pendingPollDelivery = delivery;
  }
  const receipt = delivery;
  return {
    output: receipt.output,
    outputDropped: receipt.outputDropped,
    acknowledge() {
      if (session.pendingPollDelivery === receipt) {
        receipt.recovery = undefined;
        session.pendingPollDelivery = undefined;
      }
    },
  };
}

function wakeSessionPolls(session: ProcessSession) {
  const waiters = pollWaiters.get(session);
  if (waiters) {
    for (const wake of waiters) {
      wake();
    }
  }
}

/** Waits for this exact process's output, exit, timeout, or caller cancellation. */
export function waitForSessionPoll(
  session: ProcessSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (
    session.exited ||
    session.pendingPollDelivery ||
    session.pendingStdoutChars + session.pendingStderrChars > 0 ||
    session.pendingOutputDropped ||
    signal?.aborted
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const waiters = pollWaiters.get(session) ?? new Set<() => void>();
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      waiters.delete(wake);
      if (waiters.size === 0) {
        pollWaiters.delete(session);
      }
      resolve();
    };
    // Retain one timer so a one-shot caller stays alive until the result arrives.
    const timer = setTimeout(wake, timeoutMs);
    waiters.add(wake);
    pollWaiters.set(session, waiters);
    signal?.addEventListener("abort", wake, { once: true });
  });
}

/** Moves a session to finished state and records exit metadata. */
export function markExited(
  session: ProcessSession,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | number | null,
  status: Exclude<ProcessStatus, "running">,
  exitReason?: TerminationReason,
  noOutputTimedOut?: boolean,
) {
  // Visibility can be cleared before process termination. Keep suspension
  // blocked until the process owner reports the actual terminal transition.
  session.terminalStatus = status;
  session.exited = true;
  delete session.processActivity;
  session.exitCode = exitCode;
  session.exitSignal = exitSignal;
  session.exitReason = exitReason;
  session.noOutputTimedOut = noOutputTimedOut;
  // Finalizer diagnostics are already appended. Freeze output before retention
  // accounts for its size, and release the live per-callback chunk objects.
  const delivery = session.pendingPollDelivery;
  const staged = delivery?.recovery;
  if (delivery && staged && "stdout" in staged && typeof session.pendingOutput !== "string") {
    delivery.recovery =
      session.pendingStdoutChars || session.pendingStderrChars || session.pendingOutputDropped
        ? finishPendingReplay(staged, session.pendingOutput, pendingStreamCap(session))
        : undefined;
  }
  const pending = drainSession(session);
  session.pendingOutput = pending.output;
  session.pendingOutputDropped = pending.outputDropped;
  session.output.freeze();
  moveToFinished(session);
  wakeSessionPolls(session);
  if (session.backgrounded) {
    queueProcessChange(session);
  }
  exitWakeRecorder?.exited(session);
  if (!session.finalizing) {
    settleExecSessionFinalization(session);
  }
}

/** Releases scope joins after the process owner's task and notification work settles. */
export function settleExecSessionFinalization(session: ProcessSession): void {
  session.finalizing = false;
  const active = activeExecSessions.get(session.id);
  if (active?.session === session) {
    if (!session.requestCleanup?.active || session.adopted) {
      activeExecSessions.delete(session.id);
    } else {
      const { id, scopeKey, agentId, startedAt, requestCleanup, finalizationFailed } = session;
      const cleanup = {
        ...withExecRequestOwners(
          { id, scopeKey, agentId, startedAt, requestCleanup, finalizationFailed },
          readExecRequestOwners(session),
        ),
        exited: true,
        backgrounded: false,
        get cleanupUncertain() {
          return requestCleanup.uncertain;
        },
      };
      active.session = cleanup;
      const retire = () => {
        if (activeExecSessions.get(id)?.session === cleanup) {
          activeExecSessions.delete(id);
        }
      };
      void requestCleanup.extinction.then(retire, retire);
    }
    active.settled?.resolve();
  }
}

/** Publish accepted Stop while cleanup still owns the terminal transition. */
export function markCancellationRequested(session: ExecSessionForCancellation) {
  if (session.cancellationRequested) {
    return;
  }
  session.cancellationRequested = true;
  if (session.backgrounded) {
    queueProcessChange(session);
  }
}

/** Marks a running session as reconnectable after the exec call returns. */
export function markBackgrounded(session: ProcessSession) {
  if (!session.backgrounded) {
    queueProcessChange(session);
    exitWakeRecorder?.backgrounded(session);
  }
  session.backgrounded = true;
  const active = activeExecSessions.get(session.id);
  if (active?.session === session) {
    active.promoted = true;
  }
}

/** Retains the precise completion-event removal handle on its process owner. */
export function recordNotifyOnExitRemoval(
  session: ProcessSession,
  remove: NotifyOnExitRemoval,
): void {
  if (session.terminalPollObserved || session.requestCancelled) {
    remove();
    return;
  }
  session.notifyOnExitRemoval = remove;
}

/** Shared process visibility is not delivery to the chat that launched the command. */
export function acknowledgeNotifyOnExitFrom(
  session: ProcessSession,
  reader: Pick<ProcessSession, "agentId" | "sessionKey"> | undefined,
): void {
  const instance = processInstances.get(session);
  if (
    instance &&
    session.agentId === reader?.agentId &&
    instance.ownerDigest === (reader?.sessionKey ? sha256Hex(reader.sessionKey) : undefined)
  ) {
    session.terminalPollObserved = true;
    removeNotifyOnExit(session);
  }
}

/** Retire notification custody without claiming that retained output was observed. */
export function removeNotifyOnExit(record: { notifyOnExitRemoval?: NotifyOnExitRemoval }): void {
  const remove = record.notifyOnExitRemoval;
  if (!remove) {
    return;
  }
  remove();
  record.notifyOnExitRemoval = undefined;
}

/** Returns the number of live background exec sessions without exposing process details. */
export function getActiveBackgroundExecSessionCount(): number {
  let count = 0;
  for (const { promoted, session } of activeExecSessions.values()) {
    if (promoted && !session.durable && (!session.exited || session.finalizing)) {
      count += 1;
    }
  }
  return count;
}

// Handed off to keep running without OpenClaw; no cleanup remains to join.
const releasedSessions = new WeakSet<ExecSessionForCancellation>();

export function markExecSessionReleased(session: ProcessSession): void {
  releasedSessions.add(session);
}

/** Joins registered exec cleanup, including foreground and hidden processes. */
export async function waitForExecScope(scopeKey: string): Promise<void> {
  while (true) {
    const pending = Array.from(activeExecSessions.values())
      .filter(
        ({ session }) =>
          session.scopeKey === scopeKey &&
          !session.adopted &&
          (!session.exited || session.finalizing) &&
          !releasedSessions.has(session),
      )
      .map((active) => (active.settled ??= createDeferredCore()).promise);
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending);
  }
}

/** Cancellation captures exact records, including startup, hidden work and queued completions. */
export function listExecSessionsForCancellation(includeRetainedCleanup: false): ProcessSession[];
export function listExecSessionsForCancellation(
  includeRetainedCleanup?: true,
): ExecSessionForCancellation[];
export function listExecSessionsForCancellation(
  includeRetainedCleanup = true,
): ExecSessionForCancellation[] {
  const sessions: ExecSessionForCancellation[] = [];
  for (const [id, { session }] of activeExecSessions) {
    const current = finishedSessions.get(id) ?? session;
    if (includeRetainedCleanup || "output" in current) {
      sessions.push(current);
    }
  }
  for (const [id, session] of finishedSessions) {
    if (!activeExecSessions.has(id)) {
      sessions.push(session);
    }
  }
  return sessions;
}

export async function waitForExecSession(session: ExecSessionForCancellation): Promise<void> {
  const active = activeExecSessions.get(session.id);
  if (active?.session === session && (!session.exited || session.finalizing)) {
    await (active.settled ??= createDeferredCore()).promise;
  }
}

function moveToFinished(session: ProcessSession) {
  runningSessions.delete(session.id);

  // The supervisor owns the raw process. The registry releases only the
  // prepared stdin wrapper retained for process-tool input.
  const stdin = session.stdin;
  if (stdin) {
    if (typeof stdin.destroy === "function") {
      stdin.destroy();
    } else {
      stdin.end();
    }
    delete session.stdin;
  }

  if (!session.backgrounded) {
    return;
  }
  // Keep full completed logs; evict older records rather than silently
  // truncating the process poll/log contract or dropping the newest result.
  deleteFinishedSession(session.id);
  const endedAt = session.endedAt ?? Date.now();
  finishedSessions.set(
    session.id,
    Object.assign(session, { endedAt, expiresAt: endedAt + session.cleanupMs }),
  );
  finishedSessionOutputChars += session.output.length;
  while (
    finishedSessions.size > MAX_FINISHED_SESSION_COUNT ||
    (finishedSessions.size > 1 && finishedSessionOutputChars > MAX_FINISHED_SESSION_OUTPUT_CHARS)
  ) {
    const oldestSessionId = finishedSessions.keys().next().value;
    if (oldestSessionId === undefined) {
      break;
    }
    deleteFinishedSession(oldestSessionId);
  }
  scheduleSweeper();
}

/** Lists backgrounded running sessions visible to reconnect/poll callers. */
export function listRunningSessions() {
  return Array.from(runningSessions.values()).filter((s) => s.backgrounded);
}

/** Lists retained finished background sessions. */
export function listFinishedSessions() {
  return Array.from(finishedSessions.values());
}

const adoptedExitNotices = new WeakSet<ProcessSession>();

export function markExitNoticeAdopted(session: ProcessSession): void {
  adoptedExitNotices.add(session);
}

export function hasDeliveredExit(session: ProcessSession): boolean {
  return session.terminalPollObserved === true || adoptedExitNotices.has(session);
}

/** Test-only reset for in-memory registry state and retention timers. */
function resetProcessRegistryForTests() {
  clearTimeout(changeTimer);
  changeTimer = undefined;
  pendingChanges.clear();
  runningSessions.clear();
  finishedSessions.clear();
  processSessionStartOrders = new WeakMap();
  nextProcessSessionStartOrder = 0;
  finishedSessionOutputChars = 0;
  for (const active of activeExecSessions.values()) {
    active.settled?.resolve();
  }
  activeExecSessions.clear();
  observeDurableProcesses = undefined;
  stopSweeper();
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.bashProcessRegistryTestApi")] =
    { resetProcessRegistryForTests };
}

function scheduleSweeper() {
  const now = Date.now();
  let nextExpiration = Number.POSITIVE_INFINITY;
  for (const [id, session] of finishedSessions) {
    if (session.expiresAt <= now) {
      deleteFinishedSession(id);
    } else {
      nextExpiration = Math.min(nextExpiration, session.expiresAt);
    }
  }
  if (
    observeDurableProcesses &&
    [...activeExecSessions.values()].some(({ session }) => session.durable)
  ) {
    nextExpiration = Math.min(nextExpiration, now + 5_000);
  }
  if (!Number.isFinite(nextExpiration)) {
    stopSweeper();
    return;
  }
  // Finishing another command must not postpone an already scheduled observation.
  if (sweeper && sweeperDueAt <= nextExpiration) {
    return;
  }
  stopSweeper();
  sweeperDueAt = nextExpiration;
  sweeper = runInDetachedAsyncContext(() =>
    setTimeout(() => {
      sweeper = null;
      const observation = observeDurableProcesses?.();
      if (observation) {
        void observation.then(scheduleSweeper, scheduleSweeper);
      } else {
        scheduleSweeper();
      }
    }, nextExpiration - now),
  );
  sweeper.unref();
}

function stopSweeper() {
  if (!sweeper) {
    return;
  }
  clearTimeout(sweeper);
  sweeper = null;
}
