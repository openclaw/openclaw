import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createQueuedDiagnosticPhaseEmitter,
  emitTrustedDiagnosticEvent,
  isDiagnosticsEnabled,
} from "../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { resolveModelCostConfig } from "../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../utils/usage-format.js";
import type { IsolatedCompletionResult } from "./isolated-completion-output.js";
import type { IsolatedCompletionPurpose } from "./isolated-completion-purpose.js";
import { hasObservedModelUsage, normalizeUsage, toDiagnosticUsage } from "./usage.js";

function isSessionObserver(purpose: IsolatedCompletionPurpose | undefined) {
  return purpose === "session-observer" || purpose === "session-activity-summary";
}

export function runWithObserverDiagnostics<T>(
  { purpose, config }: { purpose?: IsolatedCompletionPurpose; config?: OpenClawConfig },
  run: () => Promise<T>,
): Promise<T> {
  if (!isSessionObserver(purpose) || !isDiagnosticsEnabled(config)) {
    return run();
  }
  return runWithDiagnosticTraceContext(createDiagnosticTraceContext(), async () => {
    const event = { type: "session.observer.run", purpose } as const;
    emitTrustedDiagnosticEvent({ ...event, phase: "started" });
    let phase: "completed" | "error" = "error";
    try {
      const result = await run();
      phase = "completed";
      return result;
    } finally {
      emitTrustedDiagnosticEvent({ ...event, phase });
    }
  });
}

type CompletionUsage = Pick<
  IsolatedCompletionResult,
  "provider" | "model" | "usage" | "diagnosticUsage"
>;

type CompletionUsageOwner = {
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  purpose?: IsolatedCompletionPurpose;
  completionId: string;
  sessionId?: string;
  sessionKey?: string;
  runtimeKind: "cli" | "harness";
  provider: string;
  model: string;
  assertCurrent?: () => void;
};

async function emitIsolatedCompletionUsage(
  params: CompletionUsageOwner & {
    attemptId: string;
    result?: CompletionUsage;
  },
): Promise<void> {
  const { config, result } = params;
  if (params.purpose === "plugin-completion" || !isDiagnosticsEnabled(config)) {
    return;
  }
  const usage = normalizeUsage(result?.diagnosticUsage ?? result?.usage);
  const available = hasObservedModelUsage(usage) && usage.usageReport?.state !== "unavailable";
  const provider = result?.provider ?? params.provider;
  const model = result?.model ?? params.model;
  const observer = isSessionObserver(params.purpose) && getActiveDiagnosticTraceContext();
  emitTrustedDiagnosticEvent({
    type: "model.usage",
    ...(observer ? { trace: createChildDiagnosticTraceContext(observer) } : {}),
    agentId: params.agentId,
    provider,
    model,
    purpose: params.purpose ?? "isolated-completion",
    runtimeKind: params.runtimeKind,
    completionId: params.completionId,
    attemptId: params.attemptId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    usageReport: available ? usage.usageReport : { state: "unavailable" },
    usage: available ? toDiagnosticUsage(usage) : {},
    ...(available
      ? {
          costUsd: await estimateAggregateUsageCostAsync({
            usage,
            prepareCost: () =>
              resolveModelCostConfig({
                provider,
                model,
                config,
                agentDir: params.agentDir,
              }).catch(() => undefined),
          }),
        }
      : {}),
  });
}

export async function observeIsolatedCompletionUsage<T>(
  params: CompletionUsageOwner,
  run: (observe: (result: T) => void) => Promise<T>,
  project: (result: T) => CompletionUsage,
): Promise<T> {
  const attemptId = randomUUID();
  params.assertCurrent?.();
  let observed = false;
  let observation: Promise<void> | undefined;
  const observe = (result?: T) => {
    if (observed) {
      return;
    }
    observed = true;
    observation = (async () => {
      try {
        await emitIsolatedCompletionUsage({
          ...params,
          attemptId,
          ...(result === undefined ? {} : { result: project(result) }),
        });
      } catch {}
    })();
  };
  try {
    const result = await run(observe);
    observe(result);
    return result;
  } finally {
    observe();
    await observation;
  }
}

export function createIsolatedCompletionDiagnostics(params: {
  config?: OpenClawConfig;
  purpose?: IsolatedCompletionPurpose;
  provider: string;
  model: string;
}) {
  const emit = createQueuedDiagnosticPhaseEmitter();
  if (!emit) {
    return undefined;
  }
  const { purpose, provider, model } = params;
  const startedAt = Date.now();
  const started = performance.now();
  let config = params.config;
  let runtimeKind: "cli" | "harness" | undefined;
  let firstDispatch: number | undefined;
  let runtimeDurationMs = 0;
  let attempts = 0;
  let resultAt = started;
  let outcome: "completed" | "error" | "aborted" = "error";
  return {
    setConfig(value: OpenClawConfig) {
      config = value;
    },
    dispatch<T>(kind: "cli" | "harness", run: () => Promise<T>): Promise<T> {
      runtimeKind = kind;
      const start = performance.now();
      firstDispatch ??= start;
      attempts++;
      const finish = () => {
        runtimeDurationMs += performance.now() - start;
      };
      try {
        return run().finally(finish);
      } catch (error) {
        finish();
        throw error;
      }
    },
    complete(value: "completed" | "error" | "aborted") {
      resultAt = performance.now();
      outcome = value;
    },
    settle(settlementOutcome: "completed" | "error") {
      if (!isDiagnosticsEnabled(config)) {
        return;
      }
      try {
        const settledAt = performance.now();
        emit({
          name: "isolated-completion",
          startedAt,
          endedAt: Date.now(),
          durationMs: settledAt - started,
          details: {
            purpose: purpose ?? "isolated-completion",
            provider,
            model,
            ...(runtimeKind ? { runtimeKind } : {}),
            outcome,
            settlementOutcome,
            attempts,
            initialPreparationMs: (firstDispatch ?? resultAt) - started,
            runtimeDurationMs,
            resultDurationMs: resultAt - started,
            settlementDurationMs: settledAt - resultAt,
          },
        });
      } catch {}
    },
  };
}

export type IsolatedCompletionDiagnostics = ReturnType<typeof createIsolatedCompletionDiagnostics>;
