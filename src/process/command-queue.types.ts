export type CommandLaneBlockReason = "lane" | "group-budget" | "sibling-reservation" | null;

export type CommandLaneSnapshot = {
  lane: string;
  queuedCount: number;
  activeCount: number;
  maxConcurrent: number;
  concurrencyScope?: "session" | "swarm";
  swarmGroupKey?: string;
  saturatedLaneCount?: number;
  draining: boolean;
  generation: number;
  group?: string;
  groupActive?: number;
  groupBudget?: number;
  reservedForLane?: number;
  blockedBy?: CommandLaneBlockReason;
};

export type CommandQueueTaskDeadline =
  | { kind: "bounded"; deadlineAtMs: number }
  | { kind: "unlimited" };

export type CommandQueueWait = {
  lane: string;
  queued?: true;
  queuedAheadAtEnqueue: number;
  activeAheadAtEnqueue: number;
};

export type SubagentTaskCapacity = {
  readonly maxConcurrent: number;
  readonly waiting: Map<string, number>;
  active: number;
};

export type CommandQueueAdmissionOptions = {
  subagentTask?: SubagentTaskCapacity;
  subagentTaskOwner?: object;
  sessionTarget?: Readonly<{ agentId?: string; sessionKey?: string; sessionId: string }>;
  taskIdentity?: Readonly<{
    taskKind: string;
    sessionKey?: string;
    runId?: string;
    requesterSessionKey?: string;
    modelFallbackCandidate?: boolean;
  }>;
  maxConcurrent?: number;
  abortSignal?: AbortSignal;
  onQueued?: (wait?: Readonly<CommandQueueWait>) => void;
  warnAfterMs?: number;
  onWait?: (waitMs: number, queuedAhead: number) => void;
  priority?: "foreground" | "normal" | "background";
};

export type CommandQueueEnqueueOptions = CommandQueueAdmissionOptions & {
  taskTimeoutMs?: number;
  taskTimeoutProgressAtMs?: () => number | undefined;
  taskTimeoutSubscribe?: (
    onDeadline: (deadline: CommandQueueTaskDeadline | undefined) => void,
  ) => () => void;
  taskTimeoutAbortSignal?: AbortSignal;
  taskTimeoutAbortGraceMs?: number;
  taskTimeoutReleaseSignal?: AbortSignal;
};

export type CommandQueueEnqueueFn = <T>(
  task: () => Promise<T>,
  opts?: CommandQueueEnqueueOptions,
) => Promise<T>;
