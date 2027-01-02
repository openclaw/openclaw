import { getRuntimeConfig } from "../../config/io.js";
import {
  emitTrustedDiagnosticEvent,
  isDiagnosticsEnabled,
  runWithIngressDiagnostics,
} from "../../infra/diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../infra/diagnostic-trace-context.js";
import { hasDiagnosticTracePropagationConsumer } from "../../infra/diagnostic-trace-propagation.js";
import { resolveModelCostConfig } from "../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunMeta } from "../embedded-agent-runner/types.js";
import { hasBillableUsage, toDiagnosticUsage } from "../usage.js";
import type { AgentCommandGatewayIngressOpts } from "./types.js";

type AgentCommandResult = {
  meta?: {
    agentMeta?: Partial<EmbeddedAgentMeta>;
    durationMs?: EmbeddedAgentRunMeta["durationMs"];
  };
};

export async function captureIngressRunTrace<T>(runId: string, run: () => Promise<T>) {
  if (!hasDiagnosticTracePropagationConsumer()) {
    return { result: await run(), trace: undefined };
  }
  const traces = new Map<string, DiagnosticTraceContext | undefined>([[runId, undefined]]);
  const result = await runWithIngressDiagnostics((id, trace) => {
    if (traces.has(id)) {
      traces.set(id, trace);
    }
  }, run);
  return { result, trace: traces.get(runId) };
}

export async function emitIngressModelUsageDiagnostic(
  result: AgentCommandResult,
  opts: AgentCommandGatewayIngressOpts,
  agentDir: string,
  runTrace?: DiagnosticTraceContext,
): Promise<void> {
  const cfg = getRuntimeConfig();
  if (!isDiagnosticsEnabled(cfg)) {
    return;
  }
  const agentMeta = result.meta?.agentMeta;
  const usage = agentMeta?.diagnosticUsage ?? agentMeta?.usage;
  if (!agentMeta || !hasBillableUsage(usage)) {
    return;
  }

  const providerUsed = agentMeta.provider ?? "";
  const modelUsed = agentMeta.model ?? "";
  const costUsd = await estimateAggregateUsageCostAsync({
    usage,
    prepareCost: () =>
      resolveModelCostConfig({
        provider: providerUsed,
        model: modelUsed,
        config: cfg,
        agentDir,
      }),
  });

  emitTrustedDiagnosticEvent({
    type: "model.usage",
    ...(runTrace?.spanId ? { trace: createChildDiagnosticTraceContext(runTrace) } : {}),
    sessionKey: opts.sessionKey,
    sessionId: agentMeta.sessionId,
    channel: opts.runContext?.messageChannel ?? opts.messageChannel ?? opts.channel ?? "http",
    agentId: opts.agentId,
    provider: providerUsed,
    model: modelUsed,
    usage: toDiagnosticUsage(usage),
    lastCallUsage: agentMeta.lastCallUsage,
    context: {
      limit: agentMeta.contextTokens,
      ...(agentMeta.promptTokens !== undefined ? { used: agentMeta.promptTokens } : {}),
    },
    costUsd,
    durationMs: result.meta?.durationMs,
  });
}
