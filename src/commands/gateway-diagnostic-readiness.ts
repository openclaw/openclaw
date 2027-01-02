import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { waitForGatewayDiagnosticReadiness } from "../cli/daemon-cli/diagnostic-readiness.js";
import { DEFAULT_RESTART_HEALTH_TIMEOUT_MS } from "../cli/daemon-cli/restart-health.constants.js";
import { buildGatewayProbeConnectionDetails } from "../gateway/call.js";
import { GatewayClientRequestError } from "../gateway/client.js";
import { GatewayTransportError } from "../gateway/transport-error.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";

export async function waitForGatewayDiagnostic(
  opts: Parameters<typeof waitForGatewayDiagnosticReadiness>[0],
  runtime: RuntimeEnv,
  nextStep: "inline" | "separate" = "inline",
): Promise<number | undefined> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RESTART_HEALTH_TIMEOUT_MS;
  const startedAtMs = performance.now();
  const deadlineMs = Math.min(opts.deadlineMs ?? Infinity, startedAtMs + timeoutMs);
  const readiness = await waitForGatewayDiagnosticReadiness({
    ...opts,
    json: opts.json === true,
    deadlineMs,
    onProgress: (phase) => {
      if (!opts.json && !opts.signal?.aborted) {
        runtime.log(`Gateway is still starting (phase: ${sanitizeTerminalText(phase)}).`);
      }
    },
  });
  opts.signal?.throwIfAborted();
  if (readiness?.waitOutcome === "connected-no-operator-scope") {
    throw new GatewayClientRequestError({
      code: "FORBIDDEN",
      message: readiness.operatorScopeWarning,
      details: {
        code: "MISSING_SCOPE",
        missingScope: "operator.read",
        requiredScopes: ["operator.read"],
      },
    });
  }
  const remainingMs = Math.max(0, Math.ceil(deadlineMs - performance.now()));
  if (
    remainingMs > 0 &&
    (!readiness || readiness.healthy || readiness.waitOutcome === "channel-errors")
  ) {
    return remainingMs;
  }
  if (readiness?.waitOutcome === "still-starting") {
    if (opts.json) {
      writeRuntimeJson(runtime, {
        status: "starting",
        startupPhase: readiness.startupPhase,
      });
    }
    return undefined;
  }
  const reason =
    nextStep === "separate" && readiness?.waitOutcome === "port-held"
      ? `Gateway port ${readiness.portUsage.port} is held by another process. Stop the conflicting listener or choose another Gateway port.`
      : (readiness?.probeError ?? readiness?.startupPhase ?? "Readiness could not be confirmed.");
  const advice = nextStep === "inline" ? "\nRun openclaw gateway status --deep to diagnose." : "";
  throw new GatewayTransportError({
    kind: "timeout",
    timeoutMs,
    connectionDetails: await buildGatewayProbeConnectionDetails(opts),
    message: `${!readiness || readiness.healthy ? "Gateway diagnostic budget exhausted" : "Gateway not reachable"} after waiting ${Math.round((performance.now() - startedAtMs) / 1000)} s.\n${sanitizeTerminalText(reason)}${advice}`,
  });
}
