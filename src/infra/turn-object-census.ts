import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type CensusHarness = "embedded" | "codex" | "cli" | "acp";
export type CensusTrigger = "chat" | "subagent" | "announce" | "cron" | "heartbeat" | "other";
export type CensusOutcome = "ok" | "error" | "aborted";
type CensusKind =
  | "attempt_context"
  | "session_manager"
  | "prepared_tools"
  | "model_runtime_generation"
  | "turn_async_store"
  | "host_capability_snapshot"
  | "session_patch_entry"
  | "subagent_run_record"
  | "reply_operation";

type Counts = { created: number; finalized: number };
type Row = Counts & {
  kind: CensusKind;
  harness?: CensusHarness;
  trigger: CensusTrigger;
  outcome?: CensusOutcome;
  liveSettled: number;
};
type Registration = Counts & {
  scope: Scope;
  token: string;
  row: Row;
  live: number;
};
type Scope = {
  harness?: CensusHarness;
  trigger: CensusTrigger;
  outcome?: CensusOutcome;
  expired: boolean;
  settledAt?: number;
  live: number;
  rows?: Map<CensusKind, Row>;
  counts: Map<CensusKind, Registration>;
};

const settledAgeMs = 10 * 60_000;

function createTurnObjectCensus() {
  const rowsByLabels = new Map<string, Map<CensusKind, Row>>();
  const pendingAge = new Set<Scope>();
  const registrations = new Map<string, Registration>();
  let nextId = 0;
  let enabled = false;

  function row(scope: Scope, kind: CensusKind): Row {
    let rows = scope.rows;
    if (!rows) {
      const key = `${scope.harness ?? ""}:${scope.trigger}:${scope.outcome ?? ""}`;
      rows = rowsByLabels.get(key);
      if (!rows) {
        rows = new Map();
        rowsByLabels.set(key, rows);
      }
      scope.rows = rows;
    }
    let counts = rows.get(kind);
    if (!counts) {
      counts = {
        kind,
        harness: scope.harness,
        trigger: scope.trigger,
        outcome: scope.outcome,
        created: 0,
        finalized: 0,
        liveSettled: 0,
      };
      rows.set(kind, counts);
    }
    return counts;
  }

  const registry = new FinalizationRegistry<string>((token) => {
    const registration = registrations.get(token);
    if (!registration) {
      return;
    }
    if (--registration.live === 0) {
      registrations.delete(token);
    }
    const { scope, row: counts } = registration;
    registration.finalized++;
    counts.finalized++;
    if (scope.expired) {
      counts.liveSettled--;
    }
    if (--scope.live === 0 && scope.settledAt !== undefined) {
      pendingAge.delete(scope);
      scope.counts.clear();
    }
  });

  function ageSettled(cutoff: number) {
    for (const scope of pendingAge) {
      if (scope.settledAt! >= cutoff) {
        continue;
      }
      pendingAge.delete(scope);
      scope.expired = true;
      for (const registration of scope.counts.values()) {
        registration.row.liveSettled += registration.live;
      }
    }
  }

  function createScope(
    harness: CensusHarness | undefined,
    trigger: CensusTrigger,
  ): Scope | undefined {
    return enabled ? { harness, trigger, expired: false, live: 0, counts: new Map() } : undefined;
  }

  function register(scope: Scope | undefined, kind: CensusKind, target: object | undefined) {
    if (!scope || !target) {
      return;
    }
    let registration = scope.counts.get(kind);
    if (!registration) {
      registration = {
        scope,
        token: String(++nextId),
        row: row(scope, kind),
        live: 0,
        created: 0,
        finalized: 0,
      };
      scope.counts.set(kind, registration);
    }
    if (registration.live++ === 0) {
      registrations.set(registration.token, registration);
    }
    registry.register(target, registration.token);
    registration.row.created++;
    registration.created++;
    scope.live++;
    if (scope.expired) {
      registration.row.liveSettled++;
    } else if (scope.live === 1 && scope.settledAt !== undefined) {
      pendingAge.add(scope);
    }
  }

  function classify(
    scope: Scope | undefined,
    harness: CensusHarness | undefined,
    trigger: CensusTrigger,
    outcome?: CensusOutcome,
  ) {
    if (!scope || scope.settledAt !== undefined) {
      return;
    }
    if (scope.harness === harness && scope.trigger === trigger && scope.outcome === outcome) {
      return;
    }
    scope.harness = harness;
    scope.trigger = trigger;
    scope.outcome = outcome;
    scope.rows = undefined;
    for (const [kind, registration] of scope.counts) {
      registration.row.created -= registration.created;
      registration.row.finalized -= registration.finalized;
      registration.row = row(scope, kind);
      registration.row.created += registration.created;
      registration.row.finalized += registration.finalized;
    }
  }

  function settle(scope: Scope | undefined, outcome?: CensusOutcome) {
    if (!scope || scope.settledAt !== undefined) {
      return;
    }
    classify(scope, scope.harness, scope.trigger, outcome);
    scope.settledAt = performance.now();
    if (scope.live > 0) {
      pendingAge.add(scope);
    } else {
      scope.counts.clear();
    }
  }

  function snapshot() {
    ageSettled(performance.now() - settledAgeMs);
    return Array.from(rowsByLabels.values()).flatMap((rows) =>
      Array.from(rows.values(), (counts) => ({
        ...counts,
        live: counts.created - counts.finalized,
      })),
    );
  }

  return {
    enable: () => {
      enabled = true;
    },
    createScope,
    register,
    classify,
    settle,
    snapshot,
  };
}

const runtime = resolveGlobalSingleton(Symbol.for("openclaw.turnObjectCensus"), () => ({
  census: createTurnObjectCensus(),
  storage: new AsyncLocalStorage<Scope>(),
  owners: new WeakMap<object, Scope>(),
}));
const { census, storage, owners } = runtime;

export const enableTurnObjectCensus = census.enable;
export const readTurnObjectCensus = census.snapshot;

export function registerTurnObject(kind: CensusKind, target: object | undefined) {
  if (target) {
    census.register(storage.getStore(), kind, target);
  }
}

export function registerSessionPatchEntry(target: object | undefined, standalone?: Scope) {
  if (!target) {
    return standalone;
  }
  const current = storage.getStore();
  const patchScope = standalone ?? (current ? undefined : census.createScope(undefined, "other"));
  census.register(current ?? patchScope, "session_patch_entry", target);
  return patchScope;
}

export function registerTurnObjectOwner(
  kind: CensusKind,
  target: object,
  harness: CensusHarness | undefined,
  trigger: CensusTrigger,
  previous?: object,
) {
  if (owners.has(target)) {
    return owners.get(target);
  }
  const scope = (previous && owners.get(previous)) || census.createScope(harness, trigger);
  if (scope) {
    census.register(scope, kind, target);
    owners.set(target, scope);
  }
  return scope;
}

export const settleTurnObjectScope = census.settle;

export function settleTurnObjectOwner(target: object, outcome?: CensusOutcome) {
  census.settle(owners.get(target), outcome);
}

export function registerReplyTurnStore(operation: object, store: object) {
  census.register(owners.get(operation), "turn_async_store", store);
}

function classifyReplyScope(
  scope: Scope | undefined,
  harness: CensusHarness | undefined,
  trigger: CensusTrigger,
) {
  if (scope && scope.harness === undefined && scope.counts.has("reply_operation")) {
    census.classify(scope, harness, trigger === "other" ? scope.trigger : trigger);
  }
}

export function classifyReplyTurnObjectOwner(
  operation: object | undefined,
  harness: CensusHarness,
  trigger: CensusTrigger,
) {
  if (operation) {
    classifyReplyScope(owners.get(operation), harness, trigger);
  }
}

export function isCurrentReplyTurnObjectOwner(operation: object | undefined) {
  const scope = storage.getStore();
  return scope !== undefined && operation !== undefined && owners.get(operation) === scope;
}

export function runWithTurnObjectOwner<T>(operation: object, run: () => T): T {
  const scope = owners.get(operation);
  return scope ? storage.run(scope, run) : run();
}

export function bindTurnObjectScope<Args extends unknown[], Result>(
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  const scope = storage.getStore();
  if (!scope) {
    return run;
  }
  return (...args) => {
    classifyReplyScope(storage.getStore(), scope.harness, scope.trigger);
    return storage.run(scope, run, ...args);
  };
}

export function runWithTurnObjectCensus<T>(
  harness: CensusHarness | undefined,
  trigger: CensusTrigger,
  context: object | undefined,
  execute: () => Promise<T>,
  resultOutcome: (result: T) => CensusOutcome,
  options?: {
    signal?: AbortSignal;
    preserveParentReply?: true;
    isAbortedError?: (error: unknown) => boolean;
  },
): Promise<T> {
  const scope = census.createScope(harness, trigger);
  if (!scope) {
    return execute();
  }
  const parent = storage.getStore();
  const effectiveTrigger = trigger === "other" ? (parent?.trigger ?? trigger) : trigger;
  census.classify(scope, harness, effectiveTrigger);
  if (!options?.preserveParentReply) {
    classifyReplyScope(parent, harness, effectiveTrigger);
  }
  census.register(scope, "attempt_context", context);
  return storage.run(scope, async () => {
    let outcome: CensusOutcome = "error";
    try {
      const result = await execute();
      outcome = resultOutcome(result);
      return result;
    } catch (error) {
      if (options?.isAbortedError?.(error)) {
        outcome = "aborted";
      }
      throw error;
    } finally {
      census.settle(scope, options?.signal?.aborted ? "aborted" : outcome);
    }
  });
}
