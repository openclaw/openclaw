import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  areDiagnosticsEnabledForProcess,
  type DiagnosticPhaseSnapshot,
  emitDiagnosticPhaseCompleted,
  emitTrustedDiagnosticEvent,
} from "./diagnostic-events.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  type DiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import {
  getActivePropagatedDiagnosticTraceContext,
  getDiagnosticTraceDestinationKey,
  hasDiagnosticTracePropagationConsumer,
} from "./diagnostic-trace-propagation.js";

export type GatewayBootRestart = {
  kind: "first_start" | "crash" | "update" | "config" | "manual";
  previousExit?: string;
  reason?: string;
};

const SHUTDOWN_REASON_RE = /^(?:stop|restart) \(([^:)]+)(?::\s*([^)]*))?\)/u;
const REASON_CODE_RE =
  /^(?:SIG[A-Z0-9]{1,12}|config reload|config\.(?:apply|patch)|(?:update|gateway)\.[a-z0-9_.-]{1,64})$/u;

export function describeGatewayBootRestart(
  predecessor:
    | { outcome: string | null; reason: string | null; startup_reason?: string | null }
    | undefined,
): GatewayBootRestart {
  if (!predecessor) {
    return { kind: "first_start" };
  }
  const match = predecessor.reason ? SHUTDOWN_REASON_RE.exec(predecessor.reason) : null;
  const candidate = (match ? match[2] || match[1] : predecessor.reason)?.split(":", 1)[0]?.trim();
  const reason = [predecessor.startup_reason, candidate].find(
    (value): value is string => typeof value === "string" && REASON_CODE_RE.test(value),
  );
  return {
    kind:
      predecessor.outcome === null ||
      predecessor.outcome === "startup_failed" ||
      predecessor.outcome === "forced_stop"
        ? "crash"
        : reason?.startsWith("update.")
          ? "update"
          : reason === "config reload" || reason?.startsWith("config.")
            ? "config"
            : "manual",
    previousExit: predecessor.outcome ?? "unclean",
    ...(reason ? { reason } : {}),
  };
}

const MAX_PENDING_STARTUP_PHASES = 512;
const gatewayLifecycleLog = createSubsystemLogger("gateway/lifecycle");
let pendingStartup: { restart: GatewayBootRestart; startedAtMs: number } | undefined;

export function recordGatewayBootRestart(restart: GatewayBootRestart, startedAtMs: number): void {
  pendingStartup = { restart, startedAtMs };
  const { kind, previousExit, reason } = restart;
  gatewayLifecycleLog.info(
    `gateway boot: kind=${kind}${previousExit ? ` previousExit=${previousExit}` : ""}${reason ? ` reason=${reason}` : ""}`,
  );
}

export function takeGatewayStartupDiagnostic(fallbackStartedAtMs: number) {
  const startup = pendingStartup;
  pendingStartup = undefined;
  const startedAt = startup?.startedAtMs ?? fallbackStartedAtMs;
  const { kind, previousExit, reason } = startup?.restart ?? {};
  let root: DiagnosticTraceContext | undefined;
  let destination: string | undefined;
  let phases: DiagnosticPhaseSnapshot[] | undefined = [];
  let phasesDropped = 0;
  const selectDestination = () => {
    const current = getDiagnosticTraceDestinationKey();
    if (phases && current !== destination) {
      destination = current;
      phases.length = 0;
      phasesDropped = 0;
    }
    return current === destination;
  };
  const record = (phase: DiagnosticPhaseSnapshot) => {
    if (!hasDiagnosticTracePropagationConsumer() || !selectDestination()) {
      return false;
    }
    if (root) {
      emitDiagnosticPhaseCompleted(phase, createChildDiagnosticTraceContext(root));
    } else if (!phases) {
      return false;
    } else if (phases.length < MAX_PENDING_STARTUP_PHASES) {
      phases.push(phase);
    } else {
      phasesDropped++;
    }
    return true;
  };
  const finish = (milestone: "sidecars.ready" | "close") => {
    selectDestination();
    const pending = phases;
    phases = undefined;
    if (
      !pending ||
      ((!startup || milestone === "close") && !hasDiagnosticTracePropagationConsumer()) ||
      !areDiagnosticsEnabledForProcess()
    ) {
      return;
    }
    const endedAt = Date.now();
    root = createDiagnosticTraceContext();
    emitTrustedDiagnosticEvent({
      type: "diagnostic.phase.completed",
      name: "gateway.startup",
      trace: root,
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      details: {
        root: true,
        ...(phasesDropped ? { phasesDropped } : {}),
        ...(kind ? { restartKind: kind } : {}),
        ...(previousExit ? { previousExit } : {}),
        ...(reason ? { restartReason: reason } : {}),
      },
    });
    for (const phase of pending) {
      record(phase);
    }
    const exported = runWithDiagnosticTraceContext(root, getActivePropagatedDiagnosticTraceContext);
    root = exported?.spanId ? exported : undefined;
  };
  return { record, finish };
}
