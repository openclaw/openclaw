export type TaskIntent = "continue" | "new_task" | "status" | "unknown";

export type TaskState =
  | "requested"
  | "queued"
  | "working"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

export type TaskEvidence = {
  readonly id: string;
  readonly kind: "start" | "progress" | "completion" | "failure";
  readonly observedAt: number;
  readonly checks: readonly string[];
  readonly verified: boolean;
  readonly source: "gateway" | "session" | "operator" | "test";
};

export type TaskContract = {
  readonly requestId: string;
  readonly taskId: string;
  readonly objective: string;
  readonly scope: string;
  readonly ownerId: string;
  readonly taskChat?: string;
  readonly nextAction: string;
  readonly dueAt?: number;
  readonly state: TaskState;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly evidence: readonly TaskEvidence[];
};

export type ArbiterRequest = {
  readonly requestId: string;
  readonly ownerId: string;
  readonly objective: string;
  readonly scope: string;
  readonly nextAction: string;
  readonly existingTaskId?: string;
  readonly existingTaskChat?: string;
  readonly intent?: TaskIntent;
  readonly now?: number;
};

export type ArbiterDispatch = {
  readonly requestId: string;
  readonly taskId: string;
  readonly action: "steer" | "sessions.create" | "none";
  readonly idempotencyKey: string;
  readonly state: TaskState;
  readonly reason: string;
};

export type TaskArbiterScorecard = {
  readonly requests: number;
  readonly duplicateStarts: number;
  readonly interruptions: number;
  readonly overdueReturns: number;
  readonly verifiedDeliveries: number;
  readonly deliveryRate: number;
};

export type TaskArbiterRequestRecord = {
  readonly requestId: string;
  readonly ownerId: string;
  readonly objective: string;
  readonly scope: string;
  readonly nextAction: string;
  readonly intent: TaskIntent;
};

export type TaskArbiterSnapshot = {
  readonly tasks: readonly TaskContract[];
  readonly outbox: readonly ArbiterDispatch[];
  readonly requests: readonly TaskArbiterRequestRecord[];
  readonly scorecard: TaskArbiterScorecard;
};

export type TaskArbiterOptions = {
  readonly idFactory?: (prefix: string) => string;
  readonly verifyEvidence?: (task: TaskContract, evidence: TaskEvidence) => boolean;
};

const TERMINAL_STATES = new Set<TaskState>(["completed", "failed", "cancelled"]);
const ACTIVE_STATES = new Set<TaskState>(["requested", "queued", "working", "waiting"]);

function requireText(name: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${name} is required`);
  }
  return trimmed;
}

function defaultIdFactory(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function classifyTaskIntent(prompt: string): TaskIntent {
  const normalized = prompt.trim().toLowerCase();
  if (!normalized) {
    return "unknown";
  }
  if (/^(?:\/status\b|status\b|what(?:'s| is) (?:the )?status\b)/u.test(normalized)) {
    return "status";
  }
  if (
    /^(?:\/new\b|\/fork\b|new (?:task|feature|request)\b|separate (?:task|chat)\b)/u.test(
      normalized,
    )
  ) {
    return "new_task";
  }
  if (
    /^(?:\/continue\b|\/followup\b|continue\b|resume\b|finish\b|keep going\b)/u.test(normalized)
  ) {
    return "continue";
  }
  return "unknown";
}

function transitionAllowed(from: TaskState, to: TaskState): boolean {
  if (from === to) {
    return true;
  }
  if (from === "requested") {
    return to === "queued" || to === "cancelled";
  }
  if (from === "queued") {
    return to === "working" || to === "cancelled";
  }
  if (from === "working") {
    return to === "waiting" || to === "completed" || to === "failed" || to === "cancelled";
  }
  if (from === "waiting") {
    return to === "working" || to === "completed" || to === "failed" || to === "cancelled";
  }
  return false;
}

export class HomeTaskArbiter {
  readonly #idFactory: (prefix: string) => string;
  readonly #verifyEvidence?: (task: TaskContract, evidence: TaskEvidence) => boolean;
  readonly #tasks = new Map<string, TaskContract>();
  readonly #requests = new Map<string, string>();
  readonly #requestRecords = new Map<string, TaskArbiterRequestRecord>();
  readonly #outbox = new Map<string, ArbiterDispatch>();
  #requestsCount = 0;
  #duplicateStarts = 0;
  #interruptions = 0;
  #overdueReturns = 0;
  #verifiedDeliveries = 0;

  constructor(options: TaskArbiterOptions = {}) {
    this.#idFactory = options.idFactory ?? defaultIdFactory;
    this.#verifyEvidence = options.verifyEvidence;
  }

  request(input: ArbiterRequest): ArbiterDispatch {
    const requestId = requireText("requestId", input.requestId);
    const ownerId = requireText("ownerId", input.ownerId);
    const objective = requireText("objective", input.objective);
    const scope = requireText("scope", input.scope);
    const nextAction = requireText("nextAction", input.nextAction);
    const existing = this.#requestRecords.get(requestId);
    if (existing) {
      if (
        existing.ownerId !== ownerId ||
        existing.objective !== objective ||
        existing.scope !== scope ||
        existing.nextAction !== nextAction ||
        (input.intent ?? classifyTaskIntent(objective)) !== existing.intent
      ) {
        throw new Error("request drift does not match the original contract");
      }
      this.#duplicateStarts += 1;
      return (
        this.#outbox.get(requestId) ??
        this.#dispatchForExisting(requestId, this.#requests.get(requestId) ?? "")
      );
    }
    const intent = input.intent ?? classifyTaskIntent(objective);
    if (intent === "status" || intent === "unknown") {
      this.#requestRecords.set(requestId, {
        requestId,
        ownerId,
        objective,
        scope,
        nextAction,
        intent,
      });
      const taskId = input.existingTaskId ?? this.#idFactory("task");
      const result: ArbiterDispatch = {
        requestId,
        taskId,
        action: "none",
        idempotencyKey: `task:${requestId}`,
        state: "requested",
        reason:
          intent === "status"
            ? "status requests do not create or steer work"
            : "intent is ambiguous; decision model may classify, but policy must receive an explicit intent",
      };
      this.#outbox.set(requestId, result);
      this.#requestsCount += 1;
      return result;
    }
    if (intent === "continue") {
      const taskId = requireText("existingTaskId", input.existingTaskId ?? "");
      const task = this.#tasks.get(taskId);
      if (!task || !ACTIVE_STATES.has(task.state)) {
        throw new Error("cannot continue a task that is missing or terminal");
      }
      if (task.ownerId !== ownerId) {
        throw new Error("task owner mismatch");
      }
      if (task.scope !== scope) {
        throw new Error("task scope drift does not match the original contract");
      }
      if (input.existingTaskChat !== undefined && input.existingTaskChat !== task.taskChat) {
        throw new Error("task chat drift does not match the original contract");
      }
      this.#requestRecords.set(requestId, {
        requestId,
        ownerId,
        objective,
        scope,
        nextAction,
        intent,
      });
      const result: ArbiterDispatch = {
        requestId,
        taskId,
        action: "steer",
        idempotencyKey: `task:${requestId}`,
        state: task.state,
        reason: "explicit continuation stays on the existing task chat",
      };
      this.#requests.set(requestId, taskId);
      this.#outbox.set(requestId, result);
      this.#requestsCount += 1;
      return result;
    }
    const taskId = this.#idFactory("task");
    this.#requestRecords.set(requestId, {
      requestId,
      ownerId,
      objective,
      scope,
      nextAction,
      intent,
    });
    const now = input.now ?? Date.now();
    const task: TaskContract = {
      requestId,
      taskId,
      objective,
      scope,
      ownerId,
      ...(input.existingTaskChat ? { taskChat: input.existingTaskChat } : {}),
      nextAction,
      state: "requested",
      createdAt: now,
      updatedAt: now,
      evidence: [],
    };
    this.#tasks.set(taskId, task);
    this.#requests.set(requestId, taskId);
    this.#requestsCount += 1;
    const result: ArbiterDispatch = {
      requestId,
      taskId,
      action: "sessions.create",
      idempotencyKey: `task:${requestId}`,
      state: task.state,
      reason: "new work gets a distinct task session; steering is not a replacement for dispatch",
    };
    this.#outbox.set(requestId, result);
    return result;
  }

  transition(taskId: string, next: TaskState, now = Date.now()): TaskContract {
    const current = this.#tasks.get(requireText("taskId", taskId));
    if (!current) {
      throw new Error("task not found");
    }
    if (!transitionAllowed(current.state, next)) {
      throw new Error(`invalid task transition: ${current.state} -> ${next}`);
    }
    const updated = { ...current, state: next, updatedAt: now };
    this.#tasks.set(taskId, updated);
    return updated;
  }

  addEvidence(taskId: string, evidence: TaskEvidence): TaskContract {
    const current = this.#tasks.get(requireText("taskId", taskId));
    if (!current) {
      throw new Error("task not found");
    }
    if (!evidence.id.trim() || !evidence.kind || !evidence.source) {
      throw new Error("invalid evidence");
    }
    if (current.evidence.some((item) => item.id === evidence.id)) {
      return current;
    }
    const updated = { ...current, evidence: [...current.evidence, { ...evidence }] };
    this.#tasks.set(taskId, updated);
    return updated;
  }

  settle(taskId: string, evidence: TaskEvidence): TaskContract {
    if (evidence.kind !== "completion" || !evidence.verified || evidence.checks.length === 0) {
      throw new Error("completion requires verified evidence with at least one acceptance check");
    }
    const current = this.#tasks.get(requireText("taskId", taskId));
    if (!current || !this.#verifyEvidence?.(current, evidence)) {
      throw new Error("trusted evidence verifier is unavailable or rejected the postcondition");
    }
    const task = this.addEvidence(taskId, evidence);
    if (TERMINAL_STATES.has(task.state) && task.state !== "completed") {
      throw new Error("terminal task cannot complete");
    }
    if (task.state === "completed") {
      return task;
    }
    this.#verifiedDeliveries += 1;
    return this.transition(task.taskId, "completed", evidence.observedAt);
  }

  bindTaskChat(taskId: string, taskChat: string): TaskContract {
    const task = this.#tasks.get(requireText("taskId", taskId));
    if (!task) {
      throw new Error("task not found");
    }
    if (task.taskChat && task.taskChat !== taskChat.trim()) {
      throw new Error("task chat is already bound");
    }
    if (!taskChat.trim()) {
      throw new Error("taskChat is required");
    }
    const updated = { ...task, taskChat: taskChat.trim(), updatedAt: Date.now() };
    this.#tasks.set(taskId, updated);
    return updated;
  }

  replace(
    oldTaskId: string,
    newTaskId: string,
    ownerId: string,
    now = Date.now(),
  ): { oldTask: TaskContract; newTask: TaskContract } {
    if (oldTaskId === newTaskId) {
      throw new Error("replacement must use a distinct task");
    }
    const oldTask = this.#tasks.get(requireText("oldTaskId", oldTaskId));
    const newTask = this.#tasks.get(requireText("newTaskId", newTaskId));
    if (!oldTask || !newTask) {
      throw new Error("replacement task not found");
    }
    if (oldTask.ownerId !== ownerId || newTask.ownerId !== ownerId) {
      throw new Error("replacement owner mismatch");
    }
    if (!ACTIVE_STATES.has(oldTask.state)) {
      throw new Error("old task is not active");
    }
    if (newTask.state !== "queued" && newTask.state !== "working") {
      throw new Error("replacement must be accepted before the old task is retired");
    }
    return { oldTask: this.transition(oldTask.taskId, "cancelled", now), newTask };
  }

  reconcileDispatch(
    requestId: string,
    outcome: "started" | "not_started" | "unknown",
  ): ArbiterDispatch {
    const dispatch = this.#outbox.get(requireText("requestId", requestId));
    if (!dispatch) {
      throw new Error("request not found");
    }
    if (outcome === "unknown") {
      return dispatch;
    }
    if (outcome === "not_started") {
      const reconciled = {
        ...dispatch,
        action: "none" as const,
        reason: "dispatch did not start; manual reconciliation required",
      };
      this.#outbox.set(requestId, reconciled);
      return reconciled;
    }
    const current = this.#tasks.get(dispatch.taskId);
    if (current?.state === "requested") {
      this.transition(dispatch.taskId, "queued");
    }
    const afterQueue = this.#tasks.get(dispatch.taskId);
    if (afterQueue?.state === "queued" || afterQueue?.state === "waiting") {
      this.transition(dispatch.taskId, "working");
    }
    const reconciled = {
      ...dispatch,
      state: this.#tasks.get(dispatch.taskId)?.state ?? dispatch.state,
    };
    this.#outbox.set(requestId, reconciled);
    return reconciled;
  }

  recordOperationalEvent(kind: "interruption" | "overdue_return"): void {
    if (kind === "interruption") {
      this.#interruptions += 1;
    } else {
      this.#overdueReturns += 1;
    }
  }

  scorecard(): TaskArbiterScorecard {
    return {
      requests: this.#requestsCount,
      duplicateStarts: this.#duplicateStarts,
      interruptions: this.#interruptions,
      overdueReturns: this.#overdueReturns,
      verifiedDeliveries: this.#verifiedDeliveries,
      deliveryRate: this.#requestsCount === 0 ? 0 : this.#verifiedDeliveries / this.#requestsCount,
    };
  }

  snapshot(): TaskArbiterSnapshot {
    return {
      tasks: structuredClone([...this.#tasks.values()]),
      outbox: structuredClone([...this.#outbox.values()]),
      requests: structuredClone([...this.#requestRecords.values()]),
      scorecard: this.scorecard(),
    };
  }

  restore(snapshot: TaskArbiterSnapshot): void {
    this.#tasks.clear();
    this.#requests.clear();
    this.#requestRecords.clear();
    this.#outbox.clear();
    this.#requestsCount = snapshot.scorecard.requests;
    this.#duplicateStarts = snapshot.scorecard.duplicateStarts;
    this.#interruptions = snapshot.scorecard.interruptions;
    this.#overdueReturns = snapshot.scorecard.overdueReturns;
    this.#verifiedDeliveries = snapshot.scorecard.verifiedDeliveries;
    for (const record of snapshot.requests) {
      this.#requestRecords.set(record.requestId, { ...record });
    }
    for (const task of snapshot.tasks) {
      this.#tasks.set(task.taskId, { ...task, evidence: [...task.evidence] });
      this.#requests.set(task.requestId, task.taskId);
    }
    for (const dispatch of snapshot.outbox) {
      this.#outbox.set(dispatch.requestId, { ...dispatch });
    }
  }

  #dispatchForExisting(requestId: string, taskId: string): ArbiterDispatch {
    const task = this.#tasks.get(taskId);
    if (!task) {
      throw new Error("request points to missing task");
    }
    return {
      requestId,
      taskId,
      action: "none",
      idempotencyKey: `task:${requestId}`,
      state: task.state,
      reason: "idempotent retry returned the existing task; no second dispatch",
    };
  }
}
