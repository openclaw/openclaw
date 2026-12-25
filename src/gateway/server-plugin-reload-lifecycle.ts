import { randomUUID } from "node:crypto";
import { hasInternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  emitTrustedDiagnosticEvent,
} from "../infra/diagnostic-events.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import {
  getPluginRuntimeGeneration,
  PluginRuntimeApplicationError,
  type PluginLifecycleReason,
} from "../plugins/lifecycle.js";
import { runWithPluginForcedRetirementObserver } from "../plugins/plugin-forced-retirement-observer.js";
import type { PluginReplacementOutcome } from "../plugins/plugin-instance.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { createPluginReloadChannels } from "./server-plugin-reload-channels.js";
import type { createPluginReloadRecovery } from "./server-plugin-reload-recovery.js";
import type { createGatewayPluginRuntimeGeneration } from "./server-plugin-runtime-generation.js";

type Generation = ReturnType<typeof createGatewayPluginRuntimeGeneration>;
type Finish = Parameters<Generation["finishReload"]>;
type Facts = {
  phase: "prepare" | "drain" | "activate" | "dispose";
  committed: boolean;
  restored: boolean;
  channelRecoveryErrors: unknown[];
  releaseResourceHandoff: (() => void) | undefined;
};

type InterruptedCall = { pluginId: string; trace: DiagnosticTraceContext; at: number };

function emitPluginReloadTrace(
  trace: DiagnosticTraceContext,
  startedAt: number,
  details: { trigger: string; outcome: string; pluginIds: ReadonlySet<string> },
  interrupted: readonly InterruptedCall[],
) {
  const endedAt = Date.now();
  const generation = getPluginRuntimeGeneration();
  runWithDiagnosticTraceContext(trace, () =>
    emitTrustedDiagnosticEvent({
      type: "diagnostic.phase.completed",
      name: "gateway.plugin_reload",
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
      details: {
        root: true,
        trigger: details.trigger,
        outcome: details.outcome,
        pluginIds: [...details.pluginIds].toSorted().join(",").slice(0, 512),
        ...(generation === undefined ? {} : { generation }),
        interruptedCalls: interrupted.length,
      },
    }),
  );
  const linkSpanId = trace.spanId;
  if (!linkSpanId) {
    return;
  }
  for (const call of interrupted) {
    runWithDiagnosticTraceContext(call.trace, () =>
      emitTrustedDiagnosticEvent({
        type: "diagnostic.phase.completed",
        name: "gateway.plugin_reload.interrupted_call",
        startedAt: call.at,
        endedAt: call.at,
        durationMs: 0,
        details: { pluginId: call.pluginId, linkTraceId: trace.traceId, linkSpanId },
      }),
    );
  }
}

export function createPluginReloadLifecycle(
  requestedOperationId?: string,
  trigger: PluginLifecycleReason | "config" = "config",
) {
  const operationId = requestedOperationId ?? randomUUID();
  const outcome = createDeferredCore<PluginReplacementOutcome>();
  let started = false;
  return {
    operationId,
    replacementOperation: { operationId, settled: outcome.promise },
    async run<T>(
      this: void,
      ports: {
        previousReloadStatus: Finish[0];
        channels: Pick<ReturnType<typeof createPluginReloadChannels>, "release">;
        recovery: Pick<
          ReturnType<typeof createPluginReloadRecovery>,
          "dispose" | "unavailablePluginIds"
        >;
        finishReloadInputs: {
          changedPluginIds: Finish[2];
          runtime: {
            kernel: { pluginRuntimeGeneration: Pick<Generation, "finishReload"> };
            pluginRuntime: { registry: Finish[3] };
          };
          restartDrainSignal: AbortSignal;
          log: { error: NonNullable<Finish[5]> };
        };
      },
      body: (facts: Facts) => Promise<T>,
    ): Promise<T> {
      if (started) {
        throw new Error("Plugin reload lifecycle already ran");
      }
      started = true;
      const startedAt = Date.now();
      const trace =
        areDiagnosticsEnabledForProcess() &&
        hasInternalDiagnosticEventInterest("diagnostic.phase.completed", true)
          ? createDiagnosticTraceContext()
          : undefined;
      const interruptedCalls: InterruptedCall[] = [];
      const facts: Facts = {
        phase: "prepare",
        committed: false,
        restored: false,
        channelRecoveryErrors: [],
        releaseResourceHandoff: undefined,
      };
      let result: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        result = {
          ok: true,
          value: await (trace
            ? runWithDiagnosticTraceContext(trace, () =>
                runWithPluginForcedRetirementObserver(
                  (pluginId, callTrace) =>
                    interruptedCalls.push({
                      pluginId,
                      trace: callTrace,
                      at: Date.now(),
                    }),
                  () => body(facts),
                ),
              )
            : body(facts)),
        };
      } catch (error) {
        result = { ok: false, error };
      }
      let kind: PluginReplacementOutcome["kind"] =
        facts.phase === "dispose"
          ? "applied"
          : facts.restored
            ? "restored"
            : facts.phase === "prepare"
              ? "unchanged"
              : "failed";
      const failures: unknown[] = [];
      try {
        facts.releaseResourceHandoff?.();
        ports.channels.release(facts.committed ? "settled" : "failed");
        const inputs = ports.finishReloadInputs;
        inputs.runtime.kernel.pluginRuntimeGeneration.finishReload(
          ports.previousReloadStatus,
          kind,
          inputs.changedPluginIds,
          inputs.runtime.pluginRuntime.registry,
          ports.recovery.unavailablePluginIds,
          inputs.restartDrainSignal.aborted ? undefined : inputs.log.error,
        );
      } catch (error) {
        failures.push(error);
        kind = "failed";
      }
      try {
        await ports.recovery.dispose();
      } catch (error) {
        failures.push(error);
        kind = "failed";
      }
      if ((!result.ok && kind === "applied") || facts.channelRecoveryErrors.length) {
        kind = "failed";
      }
      if (trace) {
        emitPluginReloadTrace(
          trace,
          startedAt,
          { trigger, outcome: kind, pluginIds: ports.finishReloadInputs.changedPluginIds },
          interruptedCalls,
        );
      }
      outcome.resolve({
        kind,
        committed: facts.committed,
        unavailablePluginIds: [...ports.recovery.unavailablePluginIds],
      });
      if (!result.ok) {
        if (!failures.length) {
          throw result.error;
        }
        const cause = new AggregateError(
          [result.error, ...failures],
          "Plugin operation and cleanup failed",
        );
        if (result.error instanceof PluginRuntimeApplicationError) {
          throw new PluginRuntimeApplicationError(
            "Plugin operation and cleanup failed",
            result.error.details,
            { cause },
          );
        }
        throw cause;
      }
      if (failures.length) {
        throw failures.length === 1
          ? failures[0]
          : new AggregateError(failures, "Plugin cleanup failed");
      }
      return result.value;
    },
  };
}
