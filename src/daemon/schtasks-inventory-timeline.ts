// Opt-in measurements for the source checkout qualification. Every label is
// fixed here; Scheduler names, launcher paths, process output and errors stay private.
export type InventoryPass = "opening" | "closing";
type Phase =
  | InventoryPass
  | `${InventoryPass}Resolve`
  | `${InventoryPass}Spawn`
  | "classify"
  | "launcher"
  | "readFile"
  | "recovery"
  | "compare"
  | "recheckFile"
  | "startup";
type Check = Phase | "beforeClosing" | "afterClosing" | "afterFiles" | "inventoryGuard";
type Span = {
  count: number;
  failures: number;
  firstMs: number;
  remainingBeforeMs: number;
  lastMs: number;
  remainingAfterMs: number;
  totalMs: number;
};
const marks = ["entered", "connected", "enumerated", "encoded", "output"] as const;
type NativeOutcome = "ok" | "timeout" | "outputLimit" | "spawnError" | "signal" | "nonzero";
type Native = {
  budgetMs: number;
  outcome: NativeOutcome;
  exitCode: number | null;
  stdoutBytes: number;
  milestones: Partial<Record<(typeof marks)[number], { ms: number; rows: number }>>;
};
type Batch = { tasks: number; actions: number; unknownActions: number };

function childMilestones(stderr: unknown): Native["milestones"] {
  const result: Native["milestones"] = {};
  if (typeof stderr !== "string") {
    return result;
  }
  let next = 0;
  let previous = 0;
  for (const line of stderr.split(/\r?\n/u)) {
    if (!line.startsWith("OCINV1 ")) {
      continue;
    }
    const match =
      /^OCINV1 (entered|connected|enumerated|encoded|output) (\d{1,8}) (\d{1,7})$/u.exec(line);
    const key = marks[next];
    if (!match || !key || match[1] !== key || Number(match[2]) < previous) {
      return {};
    }
    previous = Number(match[2]);
    result[key] = { ms: previous, rows: Number(match[3]) };
    next++;
  }
  return result;
}

export class WindowsGatewayInventoryTimeline {
  private readonly origin = performance.now();
  private deadline?: number;
  private budgetMs?: number;
  private firstLimit: { phase: Check; atMs: number; remainingMs: number } | null = null;
  private budgetStop: Check | null = null;
  private readonly phases: Partial<Record<Phase, Span>> = {};
  private readonly native: Partial<Record<InventoryPass, Native>> = {};
  private readonly batches: Partial<Record<InventoryPass, Batch>> = {};

  admit(deadline: number, budgetMs: number) {
    this.deadline = deadline;
    this.budgetMs = budgetMs;
  }

  check(phase: Check, timeout = false) {
    const now = performance.now();
    if (this.deadline !== undefined && !this.firstLimit && (timeout || now >= this.deadline)) {
      this.firstLimit = {
        phase,
        atMs: Math.round(now - this.origin),
        remainingMs: Math.floor(this.deadline - now),
      };
    }
  }

  limit(phase: Check) {
    this.budgetStop ??= phase;
    this.check(phase, true);
  }

  start(phase: Phase) {
    const started = performance.now();
    const deadline = this.deadline!;
    const span = (this.phases[phase] ??= {
      count: 0,
      failures: 0,
      firstMs: Math.round(started - this.origin),
      remainingBeforeMs: Math.floor(deadline - started),
      lastMs: 0,
      remainingAfterMs: 0,
      totalMs: 0,
    });
    span.count++;
    return (failed = false) => {
      const ended = performance.now();
      span.failures += Number(failed);
      span.lastMs = Math.round(ended - this.origin);
      span.remainingAfterMs = Math.floor(deadline - ended);
      span.totalMs += ended - started;
      this.check(phase);
    };
  }

  async measure<T>(phase: Phase, run: () => Promise<T>, failed?: () => boolean): Promise<T> {
    const finish = this.start(phase);
    try {
      const result = await run();
      finish(failed?.() ?? false);
      return result;
    } catch (error) {
      finish(true);
      throw error;
    }
  }

  recordNative(
    pass: InventoryPass,
    budgetMs: number,
    outcome: NativeOutcome,
    stderr: unknown,
    exitCode: number | null = null,
    stdout: unknown = undefined,
  ) {
    this.native[pass] = {
      budgetMs,
      outcome,
      exitCode,
      stdoutBytes: typeof stdout === "string" ? Buffer.byteLength(stdout) : 0,
      milestones: childMilestones(stderr),
    };
    if (outcome === "timeout") {
      this.limit(`${pass}Spawn`);
    }
  }

  batch(pass: InventoryPass, tasks: ReadonlyArray<{ actions?: readonly unknown[] }>) {
    const counts = { tasks: tasks.length, actions: 0, unknownActions: 0 };
    for (const task of tasks) {
      counts.actions += task.actions?.length ?? 0;
      counts.unknownActions += Number(task.actions === undefined);
    }
    this.batches[pass] = counts;
  }

  receipt(outcome: "complete" | "incomplete" | "failed", services: number, errors: number) {
    const phases = structuredClone(this.phases);
    for (const span of Object.values(phases)) {
      span.totalMs = Math.round(span.totalMs);
    }
    return {
      version: 1,
      outcome,
      services,
      errors,
      elapsedMs: Math.round(performance.now() - this.origin),
      budgetMs: this.budgetMs ?? null,
      budgetStartMs:
        this.deadline === undefined || this.budgetMs === undefined
          ? null
          : Math.round(this.deadline - this.budgetMs - this.origin),
      firstLimit: this.firstLimit,
      budgetStop: this.budgetStop,
      phases,
      native: this.native,
      batches: this.batches,
    };
  }
}

export type BulkInventoryObservation = {
  timeline: WindowsGatewayInventoryTimeline;
  pass: InventoryPass;
};
