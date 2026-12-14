import type { RuntimeParityUsage } from "./runtime-parity-usage.js";

export type RuntimeParityCacheMiss = {
  turn: number;
  inputTokens: number;
  cacheRead: number;
  cacheWrite: number;
};

export type RuntimeParityCacheDiagnostics = {
  evidenceComplete?: boolean;
  assistantTurns: number;
  cacheTelemetryTurns: number;
  cacheHitTurns: number;
  cacheWriteTurns: number;
  cacheMisses: RuntimeParityCacheMiss[];
  cacheMissInputTokens: number;
  unmeasuredPostWarmTurns: number[];
};

/** Detect complete cache losses only after this conversation has actually warmed its cache. */
export function buildRuntimeParityCacheDiagnostics(
  turns: readonly (RuntimeParityUsage & { cacheScope?: string; cacheWarmthEligible?: boolean })[],
): RuntimeParityCacheDiagnostics {
  const diagnostics: RuntimeParityCacheDiagnostics = {
    assistantTurns: turns.length,
    cacheTelemetryTurns: 0,
    cacheHitTurns: 0,
    cacheWriteTurns: 0,
    cacheMisses: [],
    cacheMissInputTokens: 0,
    unmeasuredPostWarmTurns: [],
  };
  const warmedScopes = new Set<string | undefined>();

  for (const [index, usage] of turns.entries()) {
    const cacheRead = usage.cacheRead;
    const cacheWrite = usage.cacheWrite;
    const cacheWasWarmBeforeTurn = warmedScopes.has(usage.cacheScope);
    if (cacheRead !== undefined && cacheRead > 0) {
      diagnostics.cacheHitTurns += 1;
    }
    if (cacheWrite !== undefined && cacheWrite > 0) {
      diagnostics.cacheWriteTurns += 1;
    }
    if (usage.cacheWarmthEligible !== false && ((cacheRead ?? 0) > 0 || (cacheWrite ?? 0) > 0)) {
      warmedScopes.add(usage.cacheScope);
    }
    if (cacheRead === undefined || cacheWrite === undefined) {
      if (cacheWasWarmBeforeTurn) {
        diagnostics.unmeasuredPostWarmTurns.push(index + 1);
      }
      continue;
    }
    diagnostics.cacheTelemetryTurns += 1;
    const missedInputTokens = usage.inputTokens + cacheWrite;
    // A zero-read rewrite still reprocesses the entire prefix; the write only
    // repopulates the cache for a later turn and must not conceal this miss.
    if (cacheWasWarmBeforeTurn && cacheRead === 0 && missedInputTokens > 0) {
      diagnostics.cacheMisses.push({
        turn: index + 1,
        inputTokens: missedInputTokens,
        cacheRead,
        cacheWrite,
      });
      diagnostics.cacheMissInputTokens += missedInputTokens;
    }
  }

  return diagnostics;
}
