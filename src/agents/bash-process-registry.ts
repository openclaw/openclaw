import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  ExecExitDelivery,
  SessionEventReceipt,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import type { QueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.codec.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import type { EventSessionRoutingPolicy } from "../infra/event-session-routing.js";
import {
  matchesExecRequestTurn,
  readExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import type {
  ManagedRunStdin,
  ProcessRunActivity,
  TerminationReason,
} from "../process/supervisor/types.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";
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
import type { ExecOutputTrimPlan } from "./bash-tools.exec-output-trim.js";
import { canWakeOnExit, hasExitWake } from "./bash-tools.exec-output.js";
import { clampWithDefault, formatProcessListLabel, readEnvInt } from "./bash-tools.shared.js";
import type { PrivateTempFileStream } from "./sessions/tools/private-temp-file.js";
import { isSuccessfulExecExit } from "./tool-error-summary.js";

export { tail } from "./bash-process-output.js";

const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;
const MIN_JOB_TTL_MS = 60 * 1000;
const MAX_JOB_TTL_MS = 3 * 60 * 60 * 1000;
const DEFAULT_PENDING_OUTPUT_CHARS = 30_000;
const MAX_FINISHED_SESSION_COUNT = 50;
const MAX_UNREAD_SCOPES = 128;
const MAX_UNREAD_EXITS_PER_SCOPE = 128;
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

type DurableReadMark = { readonly from: number; commit: () => void };

type PendingPollDelivery = PollOutput & {
  scope: object;
  recovery?: PendingStreams | PollOutput;
  markRead?: DurableReadMark;
};

export interface ProcessSession {
  id: string;
  command: string;
  title?: string;
  mcpTask?: true;
  mcpTaskImages?: string;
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
    cancel: (assertCurrent?: () => void) => Promise<void>;
    remove: () => void;
    finalize: () => Promise<void>;
    drain: () => Promise<void>;
    markRead?: (covering?: DurableReadMark) => DurableReadMark;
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
  diagnosticTrace?: DiagnosticTraceContext;
  execDelivery?: ExecExitDelivery;
  // Null means this command already used its one stall notice.
  stallNotice?: SessionEventReceipt | null;
  operatorSource?: QueuedOperatorRecoverySource;
  sourcePolicy?: unknown;
  /** The unit of a restored service whose record doesn't say who started it. */
  unitWithoutRequester?: string;
  exitWakeAfterYield?: true;
  parentAwaitsReply?: () => boolean;
  resumesYieldedRun?: boolean;
  yieldWaiterRunId?: string;
  resumeOwnerRunId?: string;
  yieldWakeListeners?: Set<(adopted: boolean) => void>;
  runWaitsForExit?: true;
  notifyOnExit?: boolean;
  notifyOnExitEmptySuccess?: boolean;
  replyOnExit?: true;
  exitNotified?: boolean;
  exitNoticeStored?: boolean;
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
  hasNonWhitespaceOutput?: boolean;
  pendingOutput: PendingStreams | string;
  pendingStdoutChars: number;
  pendingStderrChars: number;
  pendingOutputDropped: boolean;
  pendingPollDelivery?: PendingPollDelivery;
  output: ProcessOutput;
  outputFile?: PrivateTempFileStream;
  logPath?: string;
  foregroundTrimPlan?: ExecOutputTrimPlan;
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
  wakeOwners?: readonly ExecRequestOwner[];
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

export function recordsExitWakes(): boolean {
  return exitWakeRecorder !== undefined;
}

type ExecChat = { agentId: string; sessionKey: string };
const execChatKey = (chat: ExecChat) => `${chat.agentId}\0${chat.sessionKey}`;
const processChat = (session: ProcessSession) =>
  session.sessionKey && session.agentId
    ? execChatKey({ agentId: session.agentId, sessionKey: session.sessionKey })
    : undefined;

type ExecYieldResume = { awaited: Set<ProcessSession>; exits: string[]; changed?: () => void };
const execYieldResumes = new Map<string, ExecYieldResume>();

export function getExecYieldResume(session: ProcessSession) {
  const key = processChat(session);
  return key ? execYieldResumes.get(key) : undefined;
}

export function openExecYieldResume(chat: ExecChat) {
  const key = execChatKey(chat);
  const state: ExecYieldResume = { awaited: new Set(), exits: [] };
  execYieldResumes.set(key, state);
  return {
    async next(signal?: AbortSignal): Promise<string | undefined> {
      for (;;) {
        if (state.exits.length > 0) {
          return state.exits.splice(0).join("\n\n");
        }
        if (state.awaited.size === 0 || signal?.aborted) {
          return undefined;
        }
        await new Promise<void>((resolve) => {
          state.changed = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
    [Symbol.dispose]() {
      if (execYieldResumes.get(key) === state) {
        execYieldResumes.delete(key);
      }
    },
  };
}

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
          session.notifyOnExitEmptySuccess === true &&
          session.notifySessionTarget !== undefined)),
  );
}

export function listRunningYieldedCommands(
  chat: ExecChat,
  matches: (session: ProcessSession) => boolean,
): ProcessSession[] {
  return listYieldAwaitableExecs(chat).filter(
    (session) =>
      session.resumesYieldedRun === true && !session.independentService && matches(session),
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

const exitsInDelivery = new Map<ProcessSession, { replyPromised: boolean }>();

function isExitReplyPromised(session: ProcessSession): boolean {
  return (
    session.replyOnExit === true &&
    session.backgrounded &&
    !session.cancellationRequested &&
    canWakeOnExit(session)
  );
}

export function isExitResultAwaited(session: ProcessSession, chatAnswered = false): boolean {
  return (
    (session.resumesYieldedRun === true && !chatAnswered) ||
    (exitsInDelivery.get(session)?.replyPromised ?? isExitReplyPromised(session))
  );
}

export function listAwaitedExitsInDelivery(): ProcessSession[] {
  const finalizing = listFinishedSessions().filter((session) => session.finalizing === true);
  return [...new Set([...finalizing, ...exitsInDelivery.keys()])].filter((session) =>
    isExitResultAwaited(session),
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

function queueProcessChange(session: ProcessSession, delayMs = 5_000) {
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
  if (delayMs === 0) {
    clearTimeout(changeTimer);
    changeTimer = undefined;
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
    }, delayMs).unref(),
  );
}

export function waitForExecYieldWake(runId: string, sessionKey: string, signal: AbortSignal) {
  const sessions = yieldWaiters.get(runId);
  if (
    signal.aborted ||
    !sessions ||
    !Array.from(sessions.values()).every((target) => target === sessionKey)
  ) {
    return undefined;
  }
  const listenerSets: Set<(adopted: boolean) => void>[] = [];
  const wake = createDeferredCore<boolean>();
  let pending = sessions.size;
  const finish = (adopted: boolean) => {
    abortListener[Symbol.dispose]();
    for (const listeners of listenerSets) {
      listeners.delete(settled);
    }
    wake.resolve(adopted);
  };
  const settled = (adopted: boolean) => {
    if (adopted || --pending === 0) {
      finish(adopted);
    }
  };
  const abortListener = addAbortListener(signal, () => finish(false));
  for (const session of sessions.keys()) {
    const listeners = (session.yieldWakeListeners ??= new Set());
    listeners.add(settled);
    listenerSets.push(listeners);
  }
  return wake.promise;
}

function releaseYieldWaiter(session: ProcessSession) {
  detachYieldWaiter(session);
  delete session.wakeOwners;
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
  detachYieldWaiter(session);
  if (runId) {
    const waiters = yieldWaiters.get(runId) ?? new Map<ProcessSession, string | undefined>();
    waiters.set(session, session.notifySessionTarget?.sessionKey);
    yieldWaiters.set(runId, waiters);
    session.yieldWaiterRunId = runId;
  }
  if (session.resumesYieldedRun) {
    return undefined;
  }
  const rearm = session.resumesYieldedRun === false;
  session.resumesYieldedRun = true;
  queueProcessChange(session, 0);
  if (rearm) {
    exitWakeRecorder?.backgrounded(session);
  }
  return session.durable?.setWakeRetired?.(false);
}

export function listOwnedYieldWaits(runId: string): ProcessSession[] {
  return [...(yieldWaiters.get(runId)?.keys() ?? [])].filter(
    (session) =>
      !session.independentService &&
      session.resumeOwnerRunId !== undefined &&
      yieldWaiters.get(session.resumeOwnerRunId)?.has(session),
  );
}

export function onYieldWaitReleased(
  session: ProcessSession,
  listener: (adopted: boolean) => void,
): void {
  (session.yieldWakeListeners ??= new Set()).add(listener);
}

export function retireExecExitWakes(sessions: readonly ProcessSession[]) {
  const writes: Promise<void>[] = [];
  for (const session of sessions) {
    session.resumesYieldedRun = false;
    releaseYieldWaiter(session);
    exitWakeRecorder?.exited(session);
    const write = session.durable?.setWakeRetired?.(true);
    if (write) {
      writes.push(write);
    }
    removeNotifyOnExit(session);
    queueProcessChange(session, 0);
  }
  return writes;
}

export function retireExecYieldWake(runId: string, sessionKey: string, agentId?: string) {
  return retireExecExitWakes(
    Array.from(yieldWaiters.get(runId)?.keys() ?? []).filter((session) =>
      matchesProcessOwner(session, { agentId, sessionKey }),
    ),
  );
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

// An interested caller may outlive process clear or output eviction. Do not retain the session.
const exitReceipts = new WeakMap<ProcessSession, { succeeded: boolean }>();

export function trackProcessExit(
  id: string,
  owner: ExecChat,
): Readonly<{ succeeded: boolean }> | undefined {
  const session = runningSessions.get(id) ?? finishedSessions.get(id);
  if (!session || !matchesProcessOwner(session, owner)) {
    return undefined;
  }
  const receipt = exitReceipts.get(session) ?? {
    succeeded: !session.finalizing && isSuccessfulExecExit(session.terminalStatus, session),
  };
  exitReceipts.set(session, receipt);
  return receipt;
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
  sweepUnreadExits(Date.now(), retiredScopes);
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

export function appendOutput(
  session: ProcessSession,
  stream: "stdout" | "stderr",
  chunk: string,
  alreadyRead = false,
) {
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
  if (!alreadyRead) {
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
  }
  session.totalOutputChars += chunk.length;
  session.hasNonWhitespaceOutput ||= chunk.trimStart().length > 0;
  session.outputFile?.write(chunk);
  session.output.append(ownedChunk, session.maxOutputChars, chunk.length);
  session.truncated ||= session.output.dropped;
  if (!alreadyRead) {
    wakeSessionPolls(session);
  }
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
    const drained = drainSession(session);
    if (drained.output.length > 0 || drained.outputDropped) {
      session.durable?.markRead?.();
    }
    return { ...drained, acknowledge() {} };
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
      delivery = { ...recovery, scope, markRead: session.durable?.markRead?.(delivery.markRead) };
      session.pendingPollDelivery = delivery;
    }
  } else {
    const pending = session.pendingOutput;
    const markRead = session.durable?.markRead?.();
    const drained = drainSession(session);
    if (drained.output.length === 0 && !drained.outputDropped) {
      markRead?.commit();
      return { ...drained, acknowledge() {} };
    }
    delivery = {
      ...drained,
      scope,
      recovery: typeof pending === "string" ? undefined : pending,
      markRead,
    };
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
        receipt.markRead?.commit();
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
  settleUnreadExit(session);
  const receipt = exitReceipts.get(session);
  if (receipt) {
    receipt.succeeded = isSuccessfulExecExit(session.terminalStatus, session);
  }
  if (!pendingYieldWakes.has(session)) {
    releaseYieldWaiter(session);
    if (session.exited && isExitResultAwaited(session)) {
      queueProcessChange(session, 0);
    }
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
  forgetUnreadExit(session);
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
  exitsInDelivery.set(session, { replyPromised: isExitReplyPromised(session) });
  if (session.yieldWaiterRunId || session.wakeOwners) {
    pendingYieldWakes.add(session);
  }
}

export function releaseExitWait(session: ProcessSession) {
  const awaited = isExitResultAwaited(session);
  exitsInDelivery.delete(session);
  if (awaited) {
    queueProcessChange(session, 0);
  }
}

export function settleNotifyOnExit(session: ProcessSession) {
  releaseExitWait(session);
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
  if (!session.mcpTask && matchesProcessOwner(session, reader)) {
    session.terminalPollObserved = true;
    forgetUnreadExit(session);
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

export function listActiveExecOutputPaths(): string[] {
  return Array.from(activeExecSessions.values()).flatMap(
    ({ session }) => session.outputFile?.path ?? [],
  );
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

export type TaskCommandOwner = Pick<
  ProcessSession,
  | "scopeKey"
  | "sessionKey"
  | "startedByTaskRunId"
  | "startedByRunId"
  | "taskOwnershipChecked"
  | "pendingSubagentTask"
  | "startedAt"
>;

type PrunedExit = TaskCommandOwner &
  Pick<
    ProcessSession,
    | "exitCode"
    | "exitSignal"
    | "cleanupUncertain"
    | "finalizationFailed"
    | "requestCancelled"
    | "cancellationRequested"
    | "exitReason"
  > & {
    label: string;
    id: string;
    endedAt: number;
    expiresAt: number;
  };

const unreadExits = new Map<string, Map<number, PrunedExit>>();
let nextUnreadExpiry = Infinity;

function sweepUnreadExits(now: number, retiredScopes?: Set<string>) {
  nextUnreadExpiry = Infinity;
  for (const [scope, exits] of unreadExits) {
    for (const [order, exit] of exits) {
      if (
        exit.expiresAt <= now ||
        retiredScopes?.has(scope) ||
        (exit.scopeKey && retiredScopes?.has(exit.scopeKey))
      ) {
        exits.delete(order);
      } else {
        nextUnreadExpiry = Math.min(nextUnreadExpiry, exit.expiresAt);
      }
    }
    if (!exits.size) {
      unreadExits.delete(scope);
    }
  }
}

function rememberUnreadExit(session: ProcessSession & { endedAt: number; expiresAt: number }) {
  const scope = session.sessionKey ?? session.scopeKey;
  if (
    !scope ||
    !isSubagentSessionKey(scope) ||
    !session.backgrounded ||
    session.durable?.restoredResult ||
    hasDeliveredExit(session) ||
    (session.taskOwnershipChecked && !session.startedByTaskRunId && !session.pendingSubagentTask)
  ) {
    return;
  }
  const exits = unreadExits.get(scope) ?? new Map<number, PrunedExit>();
  unreadExits.delete(scope);
  unreadExits.set(scope, exits);
  if (unreadExits.size > MAX_UNREAD_SCOPES) {
    unreadExits.delete(unreadExits.keys().next().value!);
  }
  const summary: PrunedExit = {
    scopeKey: session.scopeKey,
    sessionKey: session.sessionKey,
    startedAt: session.startedAt,
    startedByTaskRunId: session.startedByTaskRunId,
    pendingSubagentTask: session.pendingSubagentTask,
    startedByRunId: session.startedByRunId,
    taskOwnershipChecked: session.taskOwnershipChecked,
    label: formatProcessListLabel(session.command),
    id: session.id,
    exitCode: session.exitCode,
    exitSignal: session.exitSignal,
    requestCancelled: session.requestCancelled,
    cancellationRequested: session.cancellationRequested,
    exitReason: session.exitReason,
    cleanupUncertain: session.cleanupUncertain,
    finalizationFailed: session.finalizationFailed,
    endedAt: session.endedAt,
    expiresAt: session.expiresAt,
  };
  const order = processSessionStartOrders.get(session)!;
  processSessionStartOrders.set(summary, order);
  exits.set(order, summary);
  nextUnreadExpiry = Math.min(nextUnreadExpiry, summary.expiresAt);
  if (exits.size > MAX_UNREAD_EXITS_PER_SCOPE) {
    exits.delete(exits.keys().next().value!);
  }
}

function settleUnreadExit(session: ProcessSession) {
  const order = processSessionStartOrders.get(session)!;
  for (const exits of unreadExits.values()) {
    const exit = exits.get(order);
    if (exit) {
      exit.cleanupUncertain = session.cleanupUncertain;
      exit.finalizationFailed = session.finalizationFailed;
    }
  }
}

function forgetUnreadExit(session: TaskCommandOwner) {
  const scope = session.sessionKey ?? session.scopeKey;
  const exits = scope ? unreadExits.get(scope) : undefined;
  if (scope && exits?.delete(processSessionStartOrders.get(session)!) && !exits.size) {
    unreadExits.delete(scope);
  }
}

export function settleUnreadExitOwnership(
  scope: string,
  pending: NonNullable<TaskCommandOwner["pendingSubagentTask"]>,
  taskRunId: string | undefined,
) {
  for (const exit of listUnreadExitSummaries(scope)) {
    if (exit.pendingSubagentTask !== pending) {
      continue;
    }
    if (!taskRunId) {
      forgetUnreadExit(exit);
      continue;
    }
    exit.startedByTaskRunId = taskRunId;
    delete exit.pendingSubagentTask;
  }
}

export function listUnreadExitSummaries(scope: string): PrunedExit[] {
  return [...(unreadExits.get(scope)?.values() ?? [])];
}

export function listPrunedTaskExits(scope: string) {
  const now = Date.now();
  return listUnreadExitSummaries(scope).filter((exit) => {
    const active = activeExecSessions.get(exit.id);
    return (
      exit.expiresAt > now &&
      (!active ||
        processSessionStartOrders.get(active.session) !== processSessionStartOrders.get(exit))
    );
  });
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
      rememberUnreadExit(retained);
      deleteFinishedSession(id);
    }
  }
  scheduleSweeper();
}

function owesExitNotice(session: ProcessSession): boolean {
  return (
    session.backgrounded &&
    !session.independentService &&
    !session.cancellationRequested &&
    !session.requestCancelled &&
    !session.terminalPollObserved &&
    !session.cleanupUncertain &&
    !session.finalizationFailed &&
    (session.exited
      ? session.notifyOnExitRemoval !== undefined ||
        (session.finalizing === true && hasExitWake(session))
      : hasExitWake(session))
  );
}

export function hasPendingOrdinaryExecResult(owner: ExecRequestOwner): boolean {
  if (!owner.identity.runId || owner.signal.aborted) {
    return false;
  }
  return [...runningSessions.values(), ...finishedSessions.values()].some((session) => {
    const owners = readExecRequestOwners(session);
    return (
      owners?.length === 1 &&
      owners[0] === owner &&
      matchesExecRequestTurn({ runId: session.startedByRunId }, { runId: owner.identity.runId }) &&
      !session.durable &&
      session.resumesYieldedRun === undefined &&
      !session.requiredSubagentHandoff &&
      !owner.signal.aborted &&
      owesExitNotice(session)
    );
  });
}

export function hasPendingExecResultFromRun(runId: string): boolean {
  return [...runningSessions.values(), ...finishedSessions.values()].some(
    (session) =>
      matchesExecRequestTurn({ runId: session.startedByRunId }, { runId }) &&
      owesExitNotice(session),
  );
}

export function listRunningSessions() {
  return Array.from(runningSessions.values()).filter((s) => s.backgrounded);
}

export function hasRunningCommandFromRun(runId: string): boolean {
  for (const session of runningSessions.values()) {
    if (
      session.backgrounded &&
      !session.independentService &&
      matchesExecRequestTurn({ runId: session.startedByRunId }, { runId })
    ) {
      return true;
    }
  }
  return false;
}

export function listFinishedSessions() {
  return Array.from(finishedSessions.values());
}

const adoptedExitNotices = new WeakSet<ProcessSession>();

export function markExitNoticeAdopted(session: ProcessSession): void {
  adoptedExitNotices.add(session);
  forgetUnreadExit(session);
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
  unreadExits.clear();
  nextUnreadExpiry = Infinity;
  processSessionStartOrders = new WeakMap();
  nextProcessSessionStartOrder = 0;
  finishedSessionOutputChars = 0;
  for (const active of activeExecSessions.values()) {
    active.settled?.resolve();
  }
  activeExecSessions.clear();
  yieldWaiters.clear();
  exitsInDelivery.clear();
  observeDurableProcesses = undefined;
  stopSweeper();
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.bashProcessRegistryTestApi")] =
    { resetProcessRegistryForTests };
}

function scheduleSweeper() {
  const now = Date.now();
  if (now >= nextUnreadExpiry) {
    sweepUnreadExits(now);
  }
  let nextExpiration = nextUnreadExpiry;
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
    nextExpiration = Math.min(nextExpiration, now + 250);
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
