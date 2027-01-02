import type {
  OwnedWait,
  SessionWatchdogDecision,
  SessionWatchdogSnapshot,
} from "./session-controller.watchdog-state.js";

export type SessionWatchdogProgress = "semantic" | "transport" | "source_arrival" | "finalization";

export type DiagnosticToolAwaiting =
  | Readonly<{
      kind: "bridge";
      method: string;
      deadlineAtMs: number | null;
      elapsedMs: number;
    }>
  | Readonly<{
      kind: "exec";
      phase: "preparing" | "running" | "settling";
      deadlineSource: "default" | "explicit" | "none";
      sessionId?: string;
    }>;

export type TrackedWatchdogTool = Omit<SessionWatchdogSnapshot["tools"][number], "deadlineAtMs"> & {
  getDeadlineAtMs: (at: number) => number;
  touch(): void;
  awaiting?: readonly DiagnosticToolAwaiting[];
};

export type SessionWatchdogWait = {
  close: (completed?: boolean) => void;
  updateDeadline(deadlineAtMs: number): void;
};
export type SessionControllerWatchdogAttempt = {
  isCurrent(): boolean;
  progress(kind: SessionWatchdogProgress, reason?: string): boolean;
  progressModel(reason?: string): boolean;
  progressTool(toolCallId: string, allowedNames: readonly string[]): boolean;
  beginWait(wait: OwnedWait): SessionWatchdogWait;
  beginTool(tool: {
    toolCallId: string;
    toolName: string;
    deadlineAtMs?: number;
    awaiting?: readonly DiagnosticToolAwaiting[];
  }): (completed?: boolean) => void;
  toolEvent(event: {
    phase: "start" | "end";
    toolCallId: string;
    toolName: string;
    deadlineAtMs?: number;
  }): void;
  beginRequest(params: {
    deadlineAtMs?: number;
    requestTimeoutMs?: number;
  }): (recoveryDeadlineAtMs?: number) => void;
  requestEvent(event: { phase: "start" | "end"; callId: string; requestTimeoutMs?: number }): void;
  setExecutionDeadline(deadlineAtMs: number | undefined): void;
  close(): void;
};
export type SessionWatchdogEffect = {
  cause: "run_stalled";
  reason: string;
  attempt?: SessionControllerWatchdogAttempt;
  isCurrent(): boolean;
  recoverExecutionDeadline?: () => Promise<boolean>;
};
export type SessionWatchdogEffectResult = "settled" | "blocked" | "resumed" | "model_recovery";
export type SessionControllerWatchdog = {
  start(): void;
  close(): void;
  snapshot(now?: number): SessionWatchdogSnapshot;
  decide(now?: number): SessionWatchdogDecision;
  /** The last stop or cleanup expiry returned blocked, and no further cleanup is due. */
  isCleanupExhausted(now?: number): boolean;
  tick(now?: number): Promise<SessionWatchdogDecision>;
  progress(kind: SessionWatchdogProgress, reason?: string): boolean;
  beginWait(wait: OwnedWait): SessionWatchdogWait;
  attachAttempt(params: {
    assertCurrent: () => void;
    nested?: boolean;
  }): SessionControllerWatchdogAttempt;
  describeStop(): { staleReason: "no_activity" | "rate_limited"; error: Error };
  beginFinalization(): void;
  beginTerminal(deadlineAtMs?: number): void;
  beginExecution(
    getDeadlineAtMs?: () => number | undefined,
    recoverDeadline?: () => Promise<boolean>,
  ): {
    setDeadline(deadlineAtMs: number | undefined): void;
    close(): void;
  };
  beginFinalizationWork(timeoutMs: number): () => void;
};
