import { observeIsolatedCompletionUsage } from "../../../../src/agents/isolated-completion-diagnostics.js";
import { runUtilityCompletion } from "../../../../src/agents/utility-completion.js";
import {
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../../src/infra/diagnostic-trace-context.js";
import { deliverOutboundPayloadsCore } from "../../../../src/infra/outbound/deliver-core.js";
import { createUnmodifiedPreparedOutboundBatch } from "../../../../src/infra/outbound/prepared-batch.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../../../src/plugins/runtime.js";
import {
  createDirectOutboundTestAdapter,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../../../src/test-utils/channel-plugins.js";

export function runOtelObserverCompletion(
  purpose: "session-observer" | "session-activity-summary",
) {
  const config = {
    agents: {
      defaults: { utilityModel: { primary: "local/primary", fallbacks: ["local/backup"] } },
    },
  };
  return runUtilityCompletion(
    {
      purpose,
      config,
      provider: "local",
      model: "primary",
      agentId: "main",
      useUtilityModel: true,
      prompt: "Synthetic task",
      systemPrompt: "",
      timeoutMs: 1000,
      classifyResult: ({ model }) =>
        model === "primary" ? { message: "invalid JSON", code: "invalid_response" } : undefined,
    },
    async ({ provider, model }) => {
      const result = {
        provider,
        model,
        text: "done",
        owner: { kind: "harness", id: "test" } as const,
        usage: { output: 1, cost: { total: 0, totalOrigin: "provider-billed" as const } },
      };
      return observeIsolatedCompletionUsage<typeof result>(
        {
          config,
          agentId: "main",
          agentDir: ".",
          purpose,
          completionId: purpose,
          runtimeKind: "harness",
          provider,
          model,
        },
        async () => result,
        (value) => value,
      );
    },
  );
}

export async function sendOtelCronAnnouncement(trace: DiagnosticTraceContext) {
  const prior = captureActivePluginRegistrySnapshot();
  const id = "matrix";
  const outbound = createDirectOutboundTestAdapter({ channel: id });
  const plugin = createOutboundTestPlugin({ id, outbound });
  const payloads = [{ text: "Synthetic report" }];
  try {
    setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
    return await runWithDiagnosticTraceContext(trace, () =>
      deliverOutboundPayloadsCore({
        cfg: {},
        channel: id,
        to: "!room:example.test",
        payloads,
        preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
      }),
    );
  } finally {
    restoreActivePluginRegistrySnapshot(prior);
  }
}
