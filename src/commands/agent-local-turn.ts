import { FailoverError } from "../agents/failover/error.js";
import { measureAgentStartup } from "../agents/startup-timing.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import { readAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import { shouldShowDebugDetails } from "../cli/failure-output.js";
import {
  startOneShotDiagnosticsExporters,
  type OneShotDiagnosticsHandle,
} from "../plugins/one-shot-diagnostics.js";
import { readProviderAuthFailure } from "../plugins/provider-auth-failure.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { createYieldFollower } from "./agent-gateway-reply.js";

type EmbeddedAgentCommandOpts = Parameters<typeof import("./agent.js").agentCommand>[0];

async function runEmbeddedAgentCommand(opts: EmbeddedAgentCommandOpts, runtime: RuntimeEnv) {
  const { agentCommand } = await measureAgentStartup("command-import", () => import("./agent.js"));
  const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
  const config = await captureRuntimeConfigAsyncReader()();
  let diagnostics: OneShotDiagnosticsHandle | null = null;
  try {
    diagnostics = await startOneShotDiagnosticsExporters({
      config,
      suppressStdoutDiagnosticLogs: opts.json === true,
    });
  } catch (err) {
    runtime.error?.(`diagnostics exporter startup failed for embedded run: ${String(err)}`);
  }
  let stopLocalAuditWriter: (() => Promise<void>) | undefined;
  if (isExecutionIdentityCollectionEnabled(config)) {
    try {
      const { startAgentLocalAuditWriter } = await import("./agent-local-audit.js");
      stopLocalAuditWriter = startAgentLocalAuditWriter(config);
    } catch {}
  }
  try {
    return await agentCommand(opts, runtime);
  } catch (error) {
    if (
      !(error instanceof FailoverError) ||
      !error.requested ||
      error.providerAuthoredUserMessage ||
      shouldShowDebugDetails()
    ) {
      throw error;
    }
    const { MODEL_MEMORY_FAILURE_NOTICE } =
      await import("../agents/failover/assistant-request-failure-copy.js");
    if (error.userMessage !== MODEL_MEMORY_FAILURE_NOTICE) {
      throw error;
    }
    const signIn = readProviderAuthFailure(error);
    if (signIn) {
      const { formatProviderAuthFailureForCli } = await import("./models/auth-login-gateway.js");
      throw new Error(
        formatProviderAuthFailureForCli(signIn.reason, signIn.message, error.provider),
        { cause: error },
      );
    }
    const { resolveAgentRunFailureNotice } = await import("../agents/command/lifecycle.js");
    const copy =
      resolveAgentRunFailureNotice(error, config).errorNotice ?? MODEL_MEMORY_FAILURE_NOTICE;
    throw new Error(copy, { cause: error });
  } finally {
    await Promise.all([diagnostics?.stop(), stopLocalAuditWriter?.().catch(() => undefined)]);
  }
}

export function markAgentRunExitCode(status: unknown): void {
  if (status === undefined || status === null || status === "") {
    return;
  }
  process.exitCode = status === "ok" || status === "completed" ? 0 : 1;
}

export async function runLocalAgentCliTurn(
  opts: EmbeddedAgentCommandOpts & { abortSignal: AbortSignal },
  runtime: RuntimeEnv,
) {
  const runTurn = async () => await runEmbeddedAgentCommand(opts, runtime);
  if (!opts.json) {
    const result = await runTurn();
    markAgentRunExitCode(readAgentRunTerminalOutcome(result));
    return result;
  }
  const [
    { onAgentEvent },
    { projectAgentJobObservation, waitForAgentJob },
    { AGENT_WAIT_DEFAULT_TIMEOUT_MS },
    { formatAgentCommandJsonEnvelope },
  ] = await Promise.all([
    import("../infra/agent-events.js"),
    import("../gateway/agent-turn/agent-job.js"),
    import("../gateway/agent-turn/agent-wait.js"),
    import("../agents/command/delivery.js"),
  ]);
  const follower = createYieldFollower({ json: true, runtime });
  let sessionKey = opts.sessionKey;
  const turnRun = new Set([opts.runId]);
  const stopEvents = onAgentEvent((event) => {
    if (turnRun.has(event.runId) && event.sessionKey) {
      sessionKey = event.sessionKey;
    }
    follower.onEvent({ type: "event", event: "agent", payload: event });
  });
  try {
    const result = await runTurn();
    markAgentRunExitCode(readAgentRunTerminalOutcome(result));
    const envelope = formatAgentCommandJsonEnvelope(result);
    const followed = await follower.follow({
      turn: result,
      envelope,
      sessionKey,
      connection: opts.abortSignal,
      readRun: async ({ runId }) => {
        const snapshot = await waitForAgentJob({
          runId,
          timeoutMs: AGENT_WAIT_DEFAULT_TIMEOUT_MS,
          source: "agent",
        });
        return snapshot ? projectAgentJobObservation(snapshot) : undefined;
      },
    });
    if (followed) {
      follower.finish(sessionKey);
    } else {
      writeRuntimeJson(runtime, envelope);
    }
    return result;
  } finally {
    stopEvents();
  }
}
