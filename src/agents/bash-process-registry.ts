import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  SessionEventTarget,
  SessionEventOutcome,
} from "../auto-reply/reply/session-event-contract.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import type { ExecRequestOwner } from "../infra/exec-request-context.js";
import type {
  ManagedRunStdin,
  ProcessRunActivity,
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

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;
const MIN_JOB_TTL_MS = 60 * 1000;
const MAX_JOB_TTL_MS = 3 * 60 * 60 * 1000;
const DEFAULT_PENDING_OUTPUT_CHARS = 30_000;
const MAX_FINISHED_SESSION_COUNT = 50;
const MAX_FINISHED_SESSION_OUTPUT_CHARS = 2_000_000;

function clampTtl(value: number | undefined) {
  return clampWithDefault(value, DEFAULT_JOB_TTL_MS, MIN_JOB_TTL_MS, MAX_JOB_TTL_MS);
}

const defaultJobTtlMs = clampTtl(readEnvInt("OPENCLAW_BASH_JOB_TTL_MS", "PI_BASH_JOB_TTL_MS"));

export function resolveProcessCleanupMs(value?: number): number {
  return value === undefined ? defaultJobTtlMs : clampTtl(value);
}

type ProcessStatus = "running" | "completed" | "failed" | "killed";

type NotifyOnExitRemoval = () => boolean;

type PollOutput = { output: string; outputDropped: boolean };

type PendingPollDelivery = PollOutput & {
  scope: object;
  recovery?: PendingStreams | PollOutput;
};

export interface ProcessSession {
  id: string;
  command: string;
  title?: string;
  scopeKey?: string;
  sessionKey?: string;
  sandboxContainerName?: string;
  readonly cleanupMs: number;
  agentId?: string;
  durable?: {
    restoredResult?: boolean;
    observe: (resumeTaskCleanup?: () => Promise<void>) => Promise<void>;
    setTaskRunId?: (taskRunId: string | undefined) => Promise<void>;
    setWakeRetired?: (retired: boolean) => Promise<void>;
    cancel: (assertCurrent?: () => void) => void;
    remove: () => void;
    finalize: () => Promise<void>;
    drain: () => Promise<void>;
  };
  startedByRunId?: string;
  startedByTaskRunId?: string;
  taskOwnershipChecked?: boolean;
  pendingSubagentTask?: {
    taskRunId: string;
    runtimeKey: object;
    binding: Promise<boolean | undefined>;
  };
  eventRouting?: EventSessionRoutingPolicy;
  notifyDeliveryContext?: DeliveryContext;
  notifySessionTarget?: SessionEventTarget;
  operatorSource?: QueuedOperatorRecoverySource;
  exitWakeAfterYield?: true;
  resumesYieldedRun?: boolean;
  yieldWaiterRunId?: string;
  yieldWakeListeners?: Set<(adopted: boolean) => void>;
  execWake?: SessionEventOutcome["execWake"];
  execWakeRunId?: string;
  runWaitsForExit?: true;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  exitNotified?: boolean;
  terminalPollObserved?: boolean;
  notifyOnExitRemoval?: NotifyOnExitRemoval;
  child?: ChildProcessWithoutNullStreams;
  processActivity?: ProcessRunActivity;
  stdin?: ManagedRunStdin;
  pid?: number;
  startedAt: number;
  endedAt?: number;
  expiresAt?: number;
  cwd?: string;
  maxOutputChars: number;
  pendingMaxOutputChars?: number;
  totalOutputChars: number;
  pendingOutput: PendingStreams | string;
  pendingStdoutChars: number;
  pendingStderrChars: number;
  pendingOutputDropped: boolean;
  pendingPollDelivery?: PendingPollDelivery;
  output: ProcessOutput;
  outputFile?: PrivateTempFileStream;
  logPath?: string;
  readonly aggregated: string;
  readonly tail: string;
  exitCode?: number | null;
  exitSignal?: NodeJS.Signals | number | null;
  exitReason?: TerminationReason;
  cancellationRequested?: boolean;
  requiredSubagentHandoff?: true;
  retainAfterExit?: boolean;
  requestCancelled?: boolean;
  cleanupUncertain?: boolean;
  finalizationFailed?: boolean;
  terminalStatus?: Exclude<ProcessStatus, "running">;
  noOutputTimedOut?: boolean;
  exited: boolean;
  finalizing?: boolean;
  truncated: boolean;
  backgrounded: boolean;
  independentService?: true;
  accessLossOwners?: readonly ExecRequestOwner[];
  adopted?: {
    stop: () => Promise<{ status: "stopped" } | { status: "uncertain"; reason: string }>;
  };
  cursorKeyMode: "unknown" | "normal" | "application";
  bracketedPasteEnabled?: boolean;
}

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
const yieldWaiters = new Map<string, Map<ProcessSession, string | undefined>>();
const pendingYieldWakes = new WeakSet<ProcessSession>();
const yieldOwners = new WeakMap<ProcessSession, { signal: AbortSignal; selfSend: boolean }>();
const finishedSessions = new Map<string, ProcessSession & { endedAt: number; expiresAt: number }>();
let processSessionStartOrders = new WeakMap<object, number>();
let nextProcessSessionStartOrder = 0;
const processInstances = new WeakMap<ProcessSession, { id: string; ownerDigest?: string }>();
const activeExecSessions = new Map<
  string,
  { session: ProcessSession; promoted: boolean; settled?: Deferred }
>();
let finishedSessionOutputChars = 0;

let sweeper: NodeJS.Timeout | null = null;
let sweeperDueAt = 0;
let observeDurableProcesses: (() => Promise<void>) | undefined;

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

export function setExitWakeRecorder(recorder: ExitWakeRecorder | undefined) {
  exitWakeRecorder = recorder;
}

function hasPendingExitWake(chat: { agentId: string; sessionKey: string }): boolean {
  return exitWakeRecorder?.hasPendingWake?.(chat) === true;
}

type ExecChat = { agentId: string; sessionKey: string };
const execChatKey = (chat: ExecChat) => `${chat.agentId}\0${chat.sessionKey}`;
const processChat = (session: ProcessSession) =>
  session.sessionKey && session.agentId
    ? execChatKey({ agentId: session.agentId, sessionKey: session.sessionKey })
    : undefined;

export function listChatRunningSessions(chat: ExecChat): ProcessSession[] {
  const key = execChatKey(chat);
  return listRunningSessions().filter((session) => processChat(session) === key);
}

export function listYieldAwaitableExecs(chat: ExecChat | undefined): ProcessSession[] {
  if (!chat?.sessionKey) {
    return [];
  }
  return listChatRunningSessions(chat).filter(
    (session) =>
      !session.cancellationRequested &&
      (hasExitWake(session) ||
        (session.resumesYieldedRun !== undefined &&
          session.notifyOnExit === true &&
          session.notifySessionTarget !== undefined)),
  );
}

export function listUnclaimedExecExits(chat: ExecChat, scopeKey: string | undefined) {
  return listFinishedSessions().filter(
    (session) =>
      session.scopeKey === scopeKey &&
      matchesProcessOwner(session, chat) &&
      !hasDeliveredExit(session) &&
      !session.requestCancelled &&
      !session.cancellationRequested &&
      session.resumesYieldedRun !== false &&
      !pendingYieldWakes.has(session) &&
      !(session.resumesYieldedRun && session.finalizing),
  );
}

export function hasExecYieldWake(chat: ExecChat): boolean {
  if (
    hasPendingExitWake(chat) ||
    listYieldAwaitableExecs(chat).some((session) => session.resumesYieldedRun !== false)
  ) {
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

function queueProcessChange(session: ProcessSession) {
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

export function canAwaitWorkerCommand(
  session: ProcessSession,
  scope?:
    | "observer"
    | { signal: AbortSignal; acceptsLaunch?: (launcher: string | undefined) => boolean },
) {
  const owner = yieldOwners.get(session);
  if (scope === "observer") {
    return !owner || owner.selfSend;
  }
  return owner
    ? owner.signal === scope?.signal
    : (scope?.acceptsLaunch?.(session.startedByRunId) ?? true);
}

export function waitForExecYieldWake(
  runId: string,
  sessionKey: string,
  signal: AbortSignal,
  initialMode: "first" | "all" | "reserve" = "first",
  selfSend = false,
) {
  const reservation = { signal, selfSend };
  let waitFor = initialMode;
  if (signal.aborted) {
    return undefined;
  }
  const wake = createDeferredCore<boolean | "silent">();
  const pending = new Map<ProcessSession, (adopted: boolean) => void>();
  const childHandoffs = new Set<string>();
  let allDelivered = true;
  let terminal: true | "silent" = "silent";
  const release = (session: ProcessSession) => {
    const listener = pending.get(session);
    if (listener) {
      session.yieldWakeListeners?.delete(listener);
      pending.delete(session);
    }
    if (yieldOwners.get(session) === reservation) {
      yieldOwners.delete(session);
    }
  };
  const finish = (outcome: boolean | "silent") => {
    abortListener[Symbol.dispose]();
    for (const session of pending.keys()) {
      release(session);
    }
    wake.resolve(outcome);
  };
  const abortListener = addAbortListener(signal, () => finish(false));
  const observe = (session: ProcessSession) => {
    if (pending.has(session)) {
      return;
    }
    const listener = (adopted: boolean) => {
      release(session);
      if (waitFor === "first") {
        if (adopted || !pending.size) {
          finish(adopted);
        }
        return;
      }
      allDelivered &&= hasDeliveredExit(session);
      const next = session.execWake?.yieldedRunId;
      if (adopted && (!session.execWake || session.execWake.silent === false)) {
        terminal = true;
      }
      if (next) {
        if (!addRun(next) && !pending.size && !childHandoffs.has(next)) {
          allDelivered = false;
        }
      }
      if (!pending.size) {
        finish(allDelivered && terminal);
      }
    };
    yieldOwners.set(session, reservation);
    pending.set(session, listener);
    session.yieldWakeListeners ??= new Set();
    session.yieldWakeListeners.add(listener);
  };
  const addRun = (id: string): boolean => {
    const sessions = yieldWaiters.get(id);
    if (!sessions?.size || !Array.from(sessions.values()).every((key) => key === sessionKey)) {
      return false;
    }
    let attached = false;
    for (const session of sessions.keys()) {
      if (canAwaitWorkerCommand(session, { signal })) {
        observe(session);
        attached = true;
      }
    }
    return attached;
  };
  if (!addRun(runId)) {
    finish(false);
    return undefined;
  }
  return {
    settled: wake.promise,
    reservesOnly: () => waitFor === "reserve",
    resume(id: string, mode: typeof waitFor) {
      waitFor = mode;
      addRun(id);
    },
    *pendingWakes() {
      for (const session of pending.keys()) {
        if (session.execWakeRunId) {
          yield session.execWakeRunId;
        }
      }
    },
    recordChildYield(id: string) {
      childHandoffs.add(id);
    },
  };
}

function releaseYieldWaiter(session: ProcessSession) {
  detachYieldWaiter(session);
  if (session.yieldWakeListeners) {
    notifyListeners(session.yieldWakeListeners, adoptedExitNotices.has(session));
    delete session.yieldWakeListeners;
  }
}

function detachYieldWaiter(session: ProcessSession) {
  const runId = session.yieldWaiterRunId;
  if (!runId) {
    return;
  }
  const waiters = yieldWaiters.get(runId);
  waiters?.delete(session);
  if (!waiters?.size) {
    yieldWaiters.delete(runId);
  }
  delete session.yieldWaiterRunId;
}

export function markProcessAwaitedByYield(session: ProcessSession, runId?: string) {
  if (yieldOwners.has(session)) {
    return undefined;
  }
  detachYieldWaiter(session);
  if (runId) {
    const waiters = yieldWaiters.get(runId) ?? new Map<ProcessSession, string | undefined>();
    waiters.set(session, session.notifySessionTarget?.sessionKey);
    yieldWaiters.set(runId, waiters);
    session.yieldWaiterRunId = runId;
  }
  const rearm = session.resumesYieldedRun === false;
  if (!session.resumesYieldedRun) {
    session.resumesYieldedRun = true;
    queueProcessChange(session);
  }
  return rearm ? session.durable?.setWakeRetired?.(false) : undefined;
}

export function retireExecYieldWake(runId: string, sessionKey: string, agentId?: string) {
  const writes: Promise<void>[] = [];
  for (const session of yieldWaiters.get(runId)?.keys() ?? []) {
    if (!matchesProcessOwner(session, { agentId, sessionKey })) {
      continue;
    }
    releaseYieldWaiter(session);
    session.resumesYieldedRun = false;
    const write = session.durable?.setWakeRetired?.(true);
    if (write) {
      writes.push(write);
    }
    removeNotifyOnExit(session);
    queueProcessChange(session);
  }
  return writes;
}

export function isProcessSessionIdTaken(id: string): boolean {
  return runningSessions.has(id) || finishedSessions.has(id) || activeExecSessions.has(id);
}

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

export function compareProcessSessionStartOrder(
  left: { startedAt: number },
  right: { startedAt: number },
): number {
  return (
    right.startedAt - left.startedAt ||
    processSessionStartOrders.get(right)! - processSessionStartOrders.get(left)!
  );
}

export function processSessionInstanceId(session: ProcessSession): string {
  const id = processInstances.get(session)?.id;
  if (!id) {
    throw new Error("Process is not registered");
  }
  return id;
}

export function getSession(id: string) {
  return runningSessions.get(id);
}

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

export function appendOutput(session: ProcessSession, stream: "stdout" | "stderr", chunk: string) {
  if (!chunk || typeof session.pendingOutput === "string") {
    return;
  }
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

function drainSession(session: ProcessSession) {
  const pending = session.pendingOutput;
  const output = typeof pending === "string" ? pending : renderPendingOutput(pending);
  const outputDropped = session.pendingOutputDropped;
  session.pendingOutput =
    typeof pending === "string" ? "" : { stdout: new ProcessOutput(), stderr: new ProcessOutput() };
  session.pendingStdoutChars = 0;
  session.pendingStderrChars = 0;
  session.pendingOutputDropped = false;
  return { output, outputDropped };
}

export function prepareSessionPoll(session: ProcessSession, scope: object | undefined) {
  let delivery = session.pendingPollDelivery;
  if (!scope) {
    if (delivery && typeof session.pendingOutput === "string") {
      delivery.recovery = undefined;
    }
    return { ...drainSession(session), acknowledge() {} };
  }
  if (delivery) {
    if (delivery.scope === scope) {
      return { output: "", outputDropped: false, acknowledge() {} };
    }
    delivery.scope = scope;
    const recovery = delivery.recovery;
    if (recovery && "output" in recovery) {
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
    const timer = setTimeout(wake, timeoutMs);
    waiters.add(wake);
    pollWaiters.set(session, waiters);
    signal?.addEventListener("abort", wake, { once: true });
  });
}

export function markExited(
  session: ProcessSession,
  exitCode: number | null,
  exitSignal: NodeJS.Signals | number | null,
  status: Exclude<ProcessStatus, "running">,
  exitReason?: TerminationReason,
  noOutputTimedOut?: boolean,
) {
  session.terminalStatus = status;
  session.exited = true;
  delete session.processActivity;
  session.exitCode = exitCode;
  session.exitSignal = exitSignal;
  session.exitReason = exitReason;
  session.noOutputTimedOut = noOutputTimedOut;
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

export function settleExecSessionFinalization(session: ProcessSession): void {
  session.finalizing = false;
  if (!pendingYieldWakes.has(session)) {
    releaseYieldWaiter(session);
  }
  const active = activeExecSessions.get(session.id);
  if (active?.session === session) {
    activeExecSessions.delete(session.id);
    active.settled?.resolve();
  }
}

export function markCancellationRequested(session: ProcessSession) {
  if (session.cancellationRequested) {
    return;
  }
  session.cancellationRequested = true;
  if (session.backgrounded) {
    queueProcessChange(session);
  }
}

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

export function recordNotifyOnExitRemoval(
  session: ProcessSession,
  remove: NotifyOnExitRemoval,
): void {
  if (
    session.terminalPollObserved ||
    session.requestCancelled ||
    session.resumesYieldedRun === false
  ) {
    remove();
    return;
  }
  session.notifyOnExitRemoval = remove;
}

export function beginNotifyOnExit(session: ProcessSession) {
  if (session.yieldWaiterRunId) {
    pendingYieldWakes.add(session);
  }
}

export function settleNotifyOnExit(session: ProcessSession) {
  pendingYieldWakes.delete(session);
  releaseYieldWaiter(session);
  delete session.notifyOnExitRemoval;
}

function matchesProcessOwner(
  session: ProcessSession,
  reader: Pick<ProcessSession, "agentId" | "sessionKey"> | undefined,
): boolean {
  const instance = processInstances.get(session);
  return (
    instance !== undefined &&
    session.agentId === reader?.agentId &&
    instance.ownerDigest === (reader?.sessionKey ? sha256Hex(reader.sessionKey) : undefined)
  );
}

export function acknowledgeNotifyOnExitFrom(
  session: ProcessSession,
  reader: Pick<ProcessSession, "agentId" | "sessionKey"> | undefined,
): void {
  if (matchesProcessOwner(session, reader)) {
    session.terminalPollObserved = true;
    removeNotifyOnExit(session);
  }
}

export function removeNotifyOnExit(record: { notifyOnExitRemoval?: NotifyOnExitRemoval }): void {
  const remove = record.notifyOnExitRemoval;
  if (!remove) {
    return;
  }
  remove();
  record.notifyOnExitRemoval = undefined;
}

export function getActiveBackgroundExecSessionCount(): number {
  let count = 0;
  for (const { promoted, session } of activeExecSessions.values()) {
    if (promoted && !session.durable) {
      count += 1;
    }
  }
  return count;
}

const releasedSessions = new WeakSet<ProcessSession>();

export function markExecSessionReleased(session: ProcessSession): void {
  releasedSessions.add(session);
}

export async function waitForExecScope(scopeKey: string): Promise<void> {
  while (true) {
    const pending = Array.from(activeExecSessions.values())
      .filter(
        ({ session }) =>
          session.scopeKey === scopeKey && !session.adopted && !releasedSessions.has(session),
      )
      .map((active) => (active.settled ??= createDeferredCore()).promise);
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending);
  }
}

export function listExecSessionsForCancellation(): ProcessSession[] {
  return [
    ...new Set(
      [...activeExecSessions.values()]
        .map(({ session }) => session)
        .concat([...finishedSessions.values()]),
    ),
  ];
}

export async function waitForExecSession(session: ProcessSession): Promise<void> {
  const active = activeExecSessions.get(session.id);
  if (active?.session === session) {
    await (active.settled ??= createDeferredCore()).promise;
  }
}

function moveToFinished(session: ProcessSession) {
  runningSessions.delete(session.id);

  const stdin = session.stdin;
  if (stdin) {
    if (typeof stdin.destroy === "function") {
      stdin.destroy();
    } else {
      stdin.end();
    }
    delete session.stdin;
  }

  if (!session.backgrounded && !session.retainAfterExit) {
    return;
  }
  deleteFinishedSession(session.id);
  const endedAt = session.endedAt ?? Date.now();
  finishedSessions.set(
    session.id,
    Object.assign(session, { endedAt, expiresAt: endedAt + session.cleanupMs }),
  );
  finishedSessionOutputChars += session.output.length;
  pruneFinishedSessions();
}

function pruneFinishedSessions(): void {
  const newest = [...finishedSessions.keys()].at(-1);
  for (const [id, retained] of finishedSessions) {
    if (
      finishedSessions.size <= MAX_FINISHED_SESSION_COUNT &&
      (finishedSessions.size <= 1 ||
        finishedSessionOutputChars <= MAX_FINISHED_SESSION_OUTPUT_CHARS)
    ) {
      break;
    }
    if (id !== newest && !awaitsRunDelivery(retained)) {
      deleteFinishedSession(id);
    }
  }
  scheduleSweeper();
}

export function listRunningSessions() {
  return Array.from(runningSessions.values()).filter((s) => s.backgrounded);
}

export function listFinishedSessions() {
  return Array.from(finishedSessions.values());
}

const adoptedExitNotices = new WeakSet<ProcessSession>();

export function markExitNoticeAdopted(
  session: ProcessSession,
  wake?: SessionEventOutcome["execWake"],
): void {
  if (wake && session.yieldWakeListeners?.size) {
    session.execWake = wake;
  }
  adoptedExitNotices.add(session);
}

export function hasDeliveredExit(session: ProcessSession): boolean {
  return session.terminalPollObserved === true || adoptedExitNotices.has(session);
}

function awaitsRunDelivery(session: ProcessSession): boolean {
  return session.runWaitsForExit === true && !hasDeliveredExit(session);
}

export function releaseRunJob(session: ProcessSession): void {
  if (session.runWaitsForExit) {
    delete session.runWaitsForExit;
    pruneFinishedSessions();
  }
}

export function listRunJobs(scopeKey: string): ProcessSession[] {
  return [...runningSessions.values(), ...finishedSessions.values()].filter(
    (session) =>
      session.backgrounded &&
      session.runWaitsForExit &&
      session.scopeKey === scopeKey &&
      !hasDeliveredExit(session),
  );
}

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
  yieldWaiters.clear();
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
      if (!awaitsRunDelivery(session)) {
        deleteFinishedSession(id);
      }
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
