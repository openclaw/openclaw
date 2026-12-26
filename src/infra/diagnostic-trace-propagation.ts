import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createDiagnosticTraceContext,
  formatDiagnosticTraceparent,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  isValidDiagnosticTraceFlags,
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "./diagnostic-trace-context.js";

type PropagatedTraceContext = DiagnosticTraceContext & { readonly exportEligible?: boolean };
type ObserverPurpose = "session-observer" | "session-activity-summary";

export function isSessionObserverPurpose(purpose: string | undefined): purpose is ObserverPurpose {
  return purpose === "session-observer" || purpose === "session-activity-summary";
}

export type DiagnosticTracePropagationBridge<TEvent, TMetadata> = Readonly<{
  startSessionObserver?: (
    trace: DiagnosticTraceContext,
    purpose: ObserverPurpose,
  ) => ((failed: boolean) => void) | undefined;
  startGatewayHttpSpan?: (
    trace: DiagnosticTraceContext,
    method: string,
    scheme: "http" | "https",
  ) => (statusCode?: number, failed?: boolean) => void;
  postgresTraceComment?: boolean;
  shouldPrepareEvent?: (event: TEvent) => boolean;
  prepareEvent?: (event: TEvent, metadata: TMetadata) => void;
  resolveTraceContext: (
    traceContext: DiagnosticTraceContext,
    purpose?: "postgres",
  ) => PropagatedTraceContext | undefined;
}>;

type RegisteredDiagnosticTracePropagationBridge = DiagnosticTracePropagationBridge<
  unknown,
  unknown
>;

type DiagnosticTracePropagationState = {
  marker: symbol;
  bridges: Set<RegisteredDiagnosticTracePropagationBridge>;
  activeBridge: RegisteredDiagnosticTracePropagationBridge | undefined;
};

const DIAGNOSTIC_TRACE_PROPAGATION_STATE_KEY = Symbol.for(
  "openclaw.diagnosticTracePropagation.state.v1",
);

const tracePropagationState = resolveGlobalSingleton<DiagnosticTracePropagationState>(
  DIAGNOSTIC_TRACE_PROPAGATION_STATE_KEY,
  () => ({
    marker: DIAGNOSTIC_TRACE_PROPAGATION_STATE_KEY,
    bridges: new Set<RegisteredDiagnosticTracePropagationBridge>(),
    activeBridge: undefined,
  }),
);

export function runWithSessionObserverTrace<T>(
  purpose: ObserverPurpose,
  run: () => Promise<T>,
): Promise<T> {
  const trace = freezeDiagnosticTraceContext(createDiagnosticTraceContext());
  return runWithDiagnosticTraceContext(trace, async () => {
    let end: ((failed: boolean) => void) | undefined;
    try {
      end = tracePropagationState.activeBridge?.startSessionObserver?.(trace, purpose);
    } catch {}
    let failed = true;
    try {
      const result = await run();
      failed = false;
      return result;
    } finally {
      try {
        end?.(failed);
      } catch {}
    }
  });
}

export function hasDiagnosticTracePropagationConsumer(): boolean {
  return tracePropagationState.activeBridge?.prepareEvent !== undefined;
}

export function startDiagnosticGatewayHttpSpan(
  trace: DiagnosticTraceContext,
  method: string,
  scheme: "http" | "https",
) {
  try {
    const end = tracePropagationState.activeBridge?.startGatewayHttpSpan?.(trace, method, scheme);
    if (end) {
      return (statusCode: number | undefined, failed: boolean) => {
        try {
          end(statusCode, failed);
        } catch {
          console.error("[diagnostic-trace-propagation] failed to finish HTTP span");
        }
      };
    }
  } catch {
    console.error("[diagnostic-trace-propagation] failed to start HTTP span");
  }
  return undefined;
}

export function registerDiagnosticTracePropagationBridge(
  bridge: DiagnosticTracePropagationBridge<never, never>,
): () => void {
  const state = tracePropagationState;
  const registered = bridge as unknown as RegisteredDiagnosticTracePropagationBridge;
  if (!state.bridges.has(registered)) {
    state.bridges.add(registered);
    state.activeBridge = registered;
  }
  return () => {
    if (!state.bridges.delete(registered) || state.activeBridge !== registered) {
      return;
    }
    state.activeBridge = undefined;
    for (const remaining of state.bridges) {
      state.activeBridge = remaining;
    }
  };
}

export function shouldPrepareDiagnosticTracePropagation(event: unknown): boolean {
  const bridge = tracePropagationState.activeBridge;
  if (!bridge?.prepareEvent) {
    return false;
  }
  if (!bridge.shouldPrepareEvent) {
    return true;
  }
  try {
    return bridge.shouldPrepareEvent(event);
  } catch (error) {
    console.error(`[diagnostic-trace-propagation] prepare filter error: ${String(error)}`);
    return false;
  }
}

export function prepareDiagnosticTracePropagation(
  event: { type: string; seq: number },
  metadata: unknown,
): void {
  const bridge = tracePropagationState.activeBridge;
  if (!bridge?.prepareEvent) {
    return;
  }
  try {
    bridge.prepareEvent(event, metadata);
  } catch (error) {
    console.error(
      `[diagnostic-trace-propagation] prepare error type=${event.type} seq=${event.seq}: ${String(error)}`,
    );
  }
}

function resolveExportedTraceContext(
  bridge: RegisteredDiagnosticTracePropagationBridge,
  traceContext: DiagnosticTraceContext,
  purpose?: "postgres",
): PropagatedTraceContext | undefined {
  try {
    return bridge.resolveTraceContext(traceContext, purpose);
  } catch (error) {
    console.error(`[diagnostic-trace-propagation] resolve error: ${String(error)}`);
    return undefined;
  }
}

export function runWithExportedDiagnosticTraceContext<T>(
  trace: DiagnosticTraceContext | undefined,
  run: () => T,
): T {
  const bridge = tracePropagationState.activeBridge;
  return trace?.spanId && bridge && resolveExportedTraceContext(bridge, trace)?.spanId
    ? runWithDiagnosticTraceContext(trace, run)
    : run();
}

export function getActivePropagatedDiagnosticTraceContext(): DiagnosticTraceContext | undefined {
  const bridge = tracePropagationState.activeBridge;
  const active = getActiveDiagnosticTraceContext();
  if (!bridge || !active) {
    return undefined;
  }
  const exported = resolveExportedTraceContext(bridge, active);
  return exported && freezeDiagnosticTraceContext(exported);
}

export function formatPropagatedDiagnosticTraceparent(
  traceContext: DiagnosticTraceContext | undefined,
  options?: { requireSampledExport: boolean },
): string | undefined {
  if (!traceContext) {
    return undefined;
  }
  const bridge = tracePropagationState.activeBridge;
  if (!bridge) {
    return options?.requireSampledExport ? undefined : formatDiagnosticTraceparent(traceContext);
  }
  const propagated = resolveExportedTraceContext(bridge, traceContext);
  if (options?.requireSampledExport) {
    const flags = propagated?.traceFlags;
    if (
      propagated?.exportEligible !== true ||
      !isValidDiagnosticTraceFlags(flags) ||
      (Number.parseInt(flags, 16) & 1) === 0
    ) {
      return undefined;
    }
  }
  return formatDiagnosticTraceparent(propagated);
}

export type PostgresTrace = { traceparent: string; comment: boolean };

export function capturePostgresTrace(trace: DiagnosticTraceContext): PostgresTrace | undefined {
  const bridge = tracePropagationState.activeBridge;
  if (!bridge) {
    return undefined;
  }
  const traceparent = formatDiagnosticTraceparent(
    resolveExportedTraceContext(bridge, trace, "postgres"),
  );
  return traceparent && (Number.parseInt(traceparent.slice(-2), 16) & 1) !== 0
    ? { traceparent, comment: bridge.postgresTraceComment === true }
    : undefined;
}

export function resetDiagnosticTracePropagationForTest(): void {
  tracePropagationState.bridges.clear();
  tracePropagationState.activeBridge = undefined;
}
