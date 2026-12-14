// Runs an `openclaw agent --local` turn in this process and writes its output the way the
// Gateway route does.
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

/**
 * Run the embedded agent command with OTel diagnostics export for this
 * one-shot process: the Gateway only starts diagnostics exporters in its own
 * process, so embedded runs start one here and flush it before the CLI exits
 * (including signal exits, which happen after this returns).
 */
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
    // Exporter startup must never break the agent run itself.
    runtime.error?.(`diagnostics exporter startup failed for embedded run: ${String(err)}`);
  }
  let stopLocalAuditWriter: (() => Promise<void>) | undefined;
  if (isExecutionIdentityCollectionEnabled(config)) {
    try {
      const { startAgentLocalAuditWriter } = await import("./agent-local-audit.js");
      stopLocalAuditWriter = startAgentLocalAuditWriter(config);
    } catch {
      // Admission emits one bounded warning if evidence cannot be queued.
    }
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
    // An exhausted chain keeps its raw diagnostics for debug. Only its fixed memory notice is public.
    if (error.userMessage !== MODEL_MEMORY_FAILURE_NOTICE) {
      throw error;
    }
    // A typed sign-in refusal or billing on any leg still owns the remedy.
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
  // Unknown reported statuses fail closed; let Node drain stdout before exiting.
  process.exitCode = status === "ok" || status === "completed" ? 0 : 1;
}

/**
 * `--json` is written the way the Gateway route writes it: one document, after a yielded turn's
 * follow-up, through the same follower. The follow-up's outcome comes from the same agent-job
 * owner `agent.wait` reads, in this process.
 */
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
  // No --timeout bound: --local waits for its follow-up as it did before.
  const follower = createYieldFollower({ json: true, runtime });
  let sessionKey = opts.sessionKey;
  // agentCliCommand always sets opts.runId and the embedded run keeps it (command/prepare.ts),
  // so the turn's own events name the session it resolved, even without --session-key.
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
      // The owner agent.wait reads, in this process, with agent.wait's default wait.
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
