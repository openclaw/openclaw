import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  isCronSessionKey,
  isIncognitoSessionKey,
  parseAgentSessionKey,
} from "openclaw/plugin-sdk/routing";
import { recordDailyObservedTurn, type DailyObservedTurns } from "./decay-policy.js";
import { getWorkshopRuntime, readWorkshopRuntimeConfig, workshopLog } from "./runtime.js";

const BASELINE_NAMESPACE = "unused-archive-baseline";
const OBSERVED_HARNESSES = new Set(["openclaw", "codex"]);
const UNCOUNTED_DECAY_TRIGGERS = new Set(["cron", "heartbeat", "memory", "overflow"]);
const MAX_TURN_RECORD_RETRIES = 4;

export type CleanupObservation = {
  sinceMs: number;
  dailyObservedTurns?: DailyObservedTurns;
};

const pendingInvalidations = new Map<string, symbol>();

function openBaselineStore() {
  return getWorkshopRuntime().state.openKeyedStoreV2<CleanupObservation>({
    namespace: BASELINE_NAMESPACE,
    retention: "retained",
  });
}

async function invalidateBaseline(agentId: string): Promise<void> {
  const token = Symbol("pending baseline invalidation");
  pendingInvalidations.set(agentId, token);
  await openBaselineStore().delete(agentId);
  if (pendingInvalidations.get(agentId) === token) {
    pendingInvalidations.delete(agentId);
  }
}

async function ensureBaseline(agentId: string, nowMs: number, initialTurns?: DailyObservedTurns) {
  if (pendingInvalidations.has(agentId)) {
    await invalidateBaseline(agentId);
  }
  const store = openBaselineStore();
  const created = await store.registerIfAbsent(agentId, {
    sinceMs: nowMs,
    ...(initialTurns ? { dailyObservedTurns: initialTurns } : {}),
  });
  return { store, created };
}

function shouldCountObservedTurn(
  turn: Readonly<{ trigger?: string; sessionKey?: string; jobId?: string; countTurn?: boolean }>,
): boolean {
  if (turn.countTurn === false || turn.jobId?.trim()) {
    return false;
  }
  const trigger = turn.trigger?.trim().toLowerCase();
  if (trigger && UNCOUNTED_DECAY_TRIGGERS.has(trigger)) {
    return false;
  }
  const rawSessionKey = turn.sessionKey?.trim();
  if (!rawSessionKey) {
    return true;
  }
  if (isCronSessionKey(rawSessionKey) || isIncognitoSessionKey(rawSessionKey)) {
    return false;
  }
  const rest = (parseAgentSessionKey(rawSessionKey)?.rest ?? rawSessionKey).toLowerCase();
  return !rest.startsWith("cron:") && !rest.startsWith("hook:");
}

async function isUsageTracked(): Promise<boolean> {
  try {
    return (await getWorkshopRuntime().skills.readUsage({ skillFiles: [] })).tracked;
  } catch (error) {
    workshopLog().warn(`unused skill archive tracking unavailable: ${formatErrorMessage(error)}`);
    return false;
  }
}

export async function noteUnusedArchiveTurn(
  agentId: string,
  turn: Readonly<{
    agentHarnessId?: string;
    sandboxed?: boolean;
    trigger?: string;
    sessionKey?: string;
    jobId?: string;
    countTurn?: boolean;
  }>,
  nowMs = Date.now(),
): Promise<void> {
  const observed =
    OBSERVED_HARNESSES.has(turn.agentHarnessId ?? "") &&
    turn.sandboxed !== true &&
    (await isUsageTracked());
  if (!observed) {
    await invalidateBaseline(agentId);
    return;
  }
  const decayEnabled =
    readWorkshopRuntimeConfig().agents?.defaults?.experimental?.skillWorkshopDecay === true;
  const countTurn = decayEnabled && shouldCountObservedTurn(turn);
  const { store, created } = await ensureBaseline(
    agentId,
    nowMs,
    countTurn ? recordDailyObservedTurn(undefined, nowMs) : undefined,
  );
  if (!countTurn || created) {
    return;
  }
  for (let attempt = 0; attempt < MAX_TURN_RECORD_RETRIES; attempt += 1) {
    if (pendingInvalidations.has(agentId)) {
      return;
    }
    const observedEntry = await store.observe(agentId);
    const current = observedEntry.value ?? { sinceMs: nowMs };
    const next: CleanupObservation = {
      sinceMs: current.sinceMs,
      dailyObservedTurns: recordDailyObservedTurn(current.dailyObservedTurns, nowMs),
    };
    const result = await store.compareAndApply(agentId, observedEntry.comparison, {
      operation: "update",
      action: "set",
      value: next,
    });
    if (result.status !== "conflict") {
      return;
    }
  }
}

export async function readCleanupObservation(
  agentId: string,
  nowMs: number,
): Promise<CleanupObservation | undefined> {
  try {
    const { store } = await ensureBaseline(agentId, nowMs);
    const baseline = await store.lookup(agentId);
    return pendingInvalidations.has(agentId) ? undefined : baseline;
  } catch (error) {
    workshopLog().warn(`unused skill archive baseline unavailable: ${formatErrorMessage(error)}`);
    return undefined;
  }
}

export async function readCleanupBaselineMs(
  agentId: string,
  nowMs: number,
): Promise<number | undefined> {
  return (await readCleanupObservation(agentId, nowMs))?.sinceMs;
}
