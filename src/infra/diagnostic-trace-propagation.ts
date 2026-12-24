import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  formatDiagnosticTraceparent,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "./diagnostic-trace-context.js";

export type DiagnosticTracePropagationBridge<TEvent, TMetadata> = Readonly<{
  shouldPrepareEvent?: (event: TEvent) => boolean;
  prepareEvent?: (event: TEvent, metadata: TMetadata) => void;
  resolveTraceContext: (traceContext: DiagnosticTraceContext) => DiagnosticTraceContext | undefined;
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

export function hasDiagnosticTracePropagationConsumer(): boolean {
  return tracePropagationState.activeBridge?.prepareEvent !== undefined;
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
): DiagnosticTraceContext | undefined {
  try {
    return bridge.resolveTraceContext(traceContext);
  } catch (error) {
    console.error(`[diagnostic-trace-propagation] resolve error: ${String(error)}`);
    return undefined;
  }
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
): string | undefined {
  if (!traceContext) {
    return undefined;
  }
  const bridge = tracePropagationState.activeBridge;
  if (!bridge) {
    return formatDiagnosticTraceparent(traceContext);
  }
  return formatDiagnosticTraceparent(resolveExportedTraceContext(bridge, traceContext));
}

export function resetDiagnosticTracePropagationForTest(): void {
  tracePropagationState.bridges.clear();
  tracePropagationState.activeBridge = undefined;
}
