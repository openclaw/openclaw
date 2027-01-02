import type { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import type { PrepareAgentRuntimeAuthPlanParams } from "../../runtime-plan/prepare-auth.types.js";
import type { EmbeddedRunFailureSignal } from "../result.types.js";
import type { RevisedAttemptState } from "./revised-attempt-state.types.js";

export type RunRetryKind = "progress_continuation" | "recovery";

export type RunRetryBudget = {
  attemptsDispatched: number;
  attemptsCounted: number;
  maxAttempts: number;
};

export function createRunRetryBudget(maxAttempts: number): RunRetryBudget {
  return { attemptsDispatched: 0, attemptsCounted: 0, maxAttempts };
}

export function isRunRetryBudgetExhausted(budget: RunRetryBudget): boolean {
  return budget.attemptsCounted >= budget.maxAttempts;
}

export function beginRunAttempt(budget: RunRetryBudget): void {
  budget.attemptsDispatched += 1;
  budget.attemptsCounted += 1;
}

export function recordRunModelProgress(budget: RunRetryBudget): void {
  budget.attemptsCounted = 1;
}

export function recordRunRetry(budget: RunRetryBudget, kind: RunRetryKind): void {
  if (kind === "progress_continuation") {
    budget.attemptsCounted = Math.max(0, budget.attemptsCounted - 1);
  }
}

type CronExecExitReceipt = { readonly succeeded: boolean };

export type RunModelWorkState = {
  revision?: RevisedAttemptState & { attempts: number };
  toolRepeatRecovery?: { recoveriesUsed: number };
  conversationScribe?: ConversationScribeWork;
  hasModelWork: boolean;
  // Only a typed cron denial survives retries, not the attempt's other tool errors.
  pendingCronExecDenial?: EmbeddedRunFailureSignal;
  trackCronExecExit?: (id: string) => CronExecExitReceipt | undefined;
  cronExecRecoveryReceipts?: Set<CronExecExitReceipt>;
  offline?: Promise<boolean>;
  waitsForNetwork?: boolean;
};

export type ProviderRetryState = RunModelWorkState & {
  transientRetryCount: number;
  outputLimitRetryCount: number;
  idleRetryCount: number;
  silentSinceMs: number | null;
  silentNoticeSent: boolean;
  rateLimitSeen: boolean;
  rateLimitProfileRotations: number;
  rateLimitRotation?: PrepareAgentRuntimeAuthPlanParams["rateLimitRotation"];
  sharedTpmFallback: boolean;
  transientRetryWindowStartMs: number | null;
  transientRetryResumedAtMs: number | null;
};

export function createProviderRetryState(): ProviderRetryState {
  return {
    hasModelWork: false,
    transientRetryCount: 0,
    outputLimitRetryCount: 0,
    idleRetryCount: 0,
    silentSinceMs: null,
    silentNoticeSent: false,
    rateLimitSeen: false,
    rateLimitProfileRotations: 0,
    sharedTpmFallback: false,
    transientRetryWindowStartMs: null,
    transientRetryResumedAtMs: null,
  };
}
