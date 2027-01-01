import { AsyncContext } from "../shared/async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { hasInternalDiagnosticEventInterest } from "./diagnostic-event-listener-presence.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  createDiagnosticTraceContextFromActiveScope,
  formatDiagnosticTraceparent,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  getParticipantProcessingTrace,
  isValidDiagnosticTraceFlags,
  runWithDiagnosticTraceContext,
  runWithDiagnosticSpanParent,
  runWithParticipantProcessingTrace,
  type DiagnosticTraceContext,
} from "./diagnostic-trace-context.js";
import { withSpanOrigin } from "./diagnostic-trace-origin.js";

type McpRequest = {
  serverName: string;
  transport: "stdio" | "sse" | "streamable-http";
  method: string;
  toolName?: string;
};

type EndMcpRequest = (failure?: { type: string; rpcCode?: string }) => void;

type PropagatedTraceContext = DiagnosticTraceContext & {
  readonly exportEligible?: boolean;
  readonly traceState?: string;
};
type ObserverPurpose = "session-observer" | "session-activity-summary";
type BackgroundCompletionPurpose = ObserverPurpose | "conversation-label" | "skill-diet";
type BackgroundOperation = BackgroundCompletionPurpose | "skill-workshop-review";
type ResolvedTurnTrace = { trace: DiagnosticTraceContext; traceFlags: string };

export function isBackgroundCompletionPurpose(
  purpose: string | undefined,
): purpose is BackgroundCompletionPurpose {
  return (
    purpose === "session-observer" ||
    purpose === "session-activity-summary" ||
    purpose === "conversation-label" ||
    purpose === "skill-diet"
  );
}

export type DiagnosticTracePropagationBridge<TEvent, TMetadata> = Readonly<{
  resolveDeliveryParent?: (trace: DiagnosticTraceContext) => "retained" | "invalidated" | undefined;
  startChannelTurn?: (
    trace: DiagnosticTraceContext,
    channel: string,
    agentId?: string,
  ) => ((failed: boolean) => void) | undefined;
  noteChannelTurnOutcome?: (trace: DiagnosticTraceContext, outcome: "skipped" | "error") => void;
  retryChannelTurn?: (
    trace: DiagnosticTraceContext,
    state: "provisional" | "waiting" | "cancelled",
  ) => void;
  startMcpRequest?: (
    trace: DiagnosticTraceContext,
    request: McpRequest,
    owner: DiagnosticTraceContext,
  ) => EndMcpRequest | undefined;
  resolveTurnContext?: (trace: DiagnosticTraceContext) => ResolvedTurnTrace | undefined;
  startSessionObserver?: (
    trace: DiagnosticTraceContext,
    purpose: ObserverPurpose,
  ) => ((failed: boolean) => void) | undefined;
  startBackgroundCompletion?: (
    trace: DiagnosticTraceContext,
    purpose: BackgroundOperation,
    dispatch?: DiagnosticTraceContext,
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
    purpose?: "postgres" | "mcp" | "node",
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

const preparedTurn = new AsyncContext<{
  trace: DiagnosticTraceContext;
  deliveryTrace?: DiagnosticTraceContext;
  message: object | undefined;
  originalMessage?: object;
  canRetry?: (message: string) => boolean;
  resume?: () => void;
}>(Symbol.for("openclaw.preparedChannelTurnTrace"));

export function noteChannelTurnOutcome(outcome: "skipped" | "error"): void {
  const turn = preparedTurn.getStore();
  if (!turn?.resume || (turn.deliveryTrace ?? turn.trace) !== getActiveDiagnosticTraceContext()) {
    return;
  }
  try {
    turn.resume();
    tracePropagationState.activeBridge?.noteChannelTurnOutcome?.(turn.trace, outcome);
  } catch {}
}

export function runWithChannelParticipantTrace<T>(
  channel: string,
  agentId: string,
  message: object,
  run: () => Promise<T>,
): Promise<T> {
  const turn = preparedTurn.getStore();
  const active = getActiveDiagnosticTraceContext();
  if (!turn || turn.trace !== active) {
    return runWithDiagnosticTraceContext(createDiagnosticTraceContextFromActiveScope(), run);
  }
  if (turn.resume) {
    return runWithParticipantProcessingTrace(() =>
      runWithChannelTurnTrace(channel, { participant: agentId }, message, run),
    );
  }
  const { traceId, parentSpanId, parentKind, traceFlags } = active;
  return runWithDiagnosticTraceContext(
    createDiagnosticTraceContext({ traceId, parentSpanId, parentKind, traceFlags }),
    run,
  );
}

export function runRetryableChannelAttempt<T>(
  attempt: () => Promise<T>,
  canRetry: (message: string) => boolean,
): Promise<T> {
  const turn = preparedTurn.getStore();
  return turn?.resume && turn.trace === getActiveDiagnosticTraceContext()
    ? preparedTurn.run({ ...turn, canRetry }, attempt)
    : attempt();
}

export function resumeChannelTurnTrace(
  trace: DiagnosticTraceContext | undefined,
  processingError: string | undefined,
) {
  const turn = preparedTurn.getStore();
  if (turn?.resume && trace && (turn.trace === trace || turn.deliveryTrace === trace)) {
    turn.resume();
    if (typeof processingError === "string" && turn.canRetry?.(processingError)) {
      try {
        tracePropagationState.activeBridge?.retryChannelTurn?.(trace, "provisional");
      } catch {}
    }
  }
}

export function noteChannelTurnRetry(): ((ready: boolean) => void) | undefined {
  const turn = preparedTurn.getStore();
  if (!turn?.resume || turn.trace !== getActiveDiagnosticTraceContext()) {
    return undefined;
  }
  try {
    tracePropagationState.activeBridge?.retryChannelTurn?.(turn.trace, "waiting");
  } catch {}
  return (ready) => {
    try {
      turn.resume?.();
      if (!ready) {
        tracePropagationState.activeBridge?.retryChannelTurn?.(turn.trace, "cancelled");
      }
    } catch {}
  };
}

export async function runWithChannelTurnTrace<T>(
  channel: string,
  origin: "prepared" | "inbound" | { participant: string },
  message: object,
  run: () => Promise<T>,
  originalMessage?: object,
): Promise<T> {
  let start = tracePropagationState.activeBridge?.startChannelTurn;
  const active = getActiveDiagnosticTraceContext();
  const prepared = preparedTurn.getStore();
  if (
    origin === "inbound" &&
    prepared &&
    (prepared.message === message || prepared.originalMessage === message) &&
    prepared.trace === active
  ) {
    prepared.resume?.();
    return preparedTurn.run({ ...prepared, message: undefined, originalMessage: undefined }, run);
  }
  if (!start) {
    if (!hasInternalDiagnosticEventInterest("message.processed")) {
      return run();
    }
    if (origin === "prepared" && active) {
      return preparedTurn.run({ trace: active, message, originalMessage }, run);
    }
    if (origin === "inbound") {
      const trace = createDiagnosticTraceContextFromActiveScope();
      return runWithDiagnosticTraceContext(trace, () =>
        preparedTurn.run(
          { trace: getActiveDiagnosticTraceContext() ?? trace, message: undefined },
          run,
        ),
      );
    }
    return run();
  }
  const agentId = typeof origin === "object" ? origin.participant : undefined;
  const trace = agentId
    ? getParticipantProcessingTrace()
    : origin === "prepared" && active
      ? active
      : createDiagnosticTraceContextFromActiveScope();
  if (!trace) {
    return run();
  }
  let end: ((failed: boolean) => void) | undefined;
  try {
    if (agentId) {
      prepared?.resume?.();
    }
    end = start(trace, channel, agentId);
  } catch {}
  if (!end) {
    return run();
  }
  const resume = () => {
    const next = tracePropagationState.activeBridge?.startChannelTurn;
    if (end && next && next !== start) {
      try {
        if (agentId) {
          prepared?.resume?.();
        }
        end = next(trace, channel, agentId) ?? end;
        start = next;
      } catch {}
    }
  };
  let failed = true;
  try {
    const result = await (agentId
      ? preparedTurn.run({ trace, deliveryTrace: active, message: undefined, resume }, run)
      : trace === active
        ? preparedTurn.run({ trace, message, originalMessage, resume }, run)
        : runWithDiagnosticTraceContext(trace, () =>
            preparedTurn.run(
              { trace: getActiveDiagnosticTraceContext() ?? trace, message: undefined, resume },
              run,
            ),
          ));
    failed = false;
    return result;
  } finally {
    try {
      resume();
      end?.(failed);
    } catch {}
    end = undefined;
    start = undefined;
  }
}

type DashboardTurn = {
  ownsHarness: (runId: string) => boolean;
  dispatch?: DiagnosticTraceContext;
  harness?: DiagnosticTraceContext;
};
const dashboardTurn = new AsyncContext<DashboardTurn>(Symbol.for("openclaw.dashboardTurnTrace"));

export function runWithDashboardTurnTrace<T>(
  ownsHarness: DashboardTurn["ownsHarness"],
  run: () => T,
): T {
  return dashboardTurn.run({ ownsHarness, dispatch: getActiveDiagnosticTraceContext() }, run);
}

export function noteDashboardHarnessTrace(
  runId: string,
  trace: DiagnosticTraceContext | undefined,
) {
  const turn = dashboardTurn.getStore();
  if (turn && trace?.spanId && turn.ownsHarness(runId)) {
    turn.harness = trace;
  }
}

export function runWithBackgroundCompletionTrace<T>(
  purpose: BackgroundOperation,
  run: () => Promise<T>,
  isFailure?: (result: T) => boolean,
): Promise<T> {
  const bridge = tracePropagationState.activeBridge;
  const observer = purpose === "session-observer" || purpose === "session-activity-summary";
  if (!observer && !bridge?.startBackgroundCompletion) {
    return run();
  }
  let dispatch: DiagnosticTraceContext | undefined;
  if (purpose === "conversation-label") {
    const active = getActiveDiagnosticTraceContext();
    const dashboard = dashboardTurn.getStore();
    const fromDispatch =
      !active ||
      (active.traceId === dashboard?.dispatch?.traceId &&
        active.spanId === dashboard.dispatch.spanId);
    if (fromDispatch) {
      dispatch = dashboard?.dispatch;
    }
    const harness = fromDispatch && dashboard?.harness;
    let turn: ResolvedTurnTrace | undefined;
    try {
      turn =
        (harness ? bridge?.resolveTurnContext?.(harness) : undefined) ??
        (active && bridge?.resolveTurnContext?.(active));
    } catch {}
    if (turn) {
      return runWithDiagnosticSpanParent(turn.trace, turn.traceFlags, run);
    }
  }
  const trace = freezeDiagnosticTraceContext(createDiagnosticTraceContext());
  let end: ((failed: boolean) => void) | undefined;
  try {
    if (observer) {
      end = bridge?.startSessionObserver?.(trace, purpose);
    } else {
      end = dispatch
        ? bridge?.startBackgroundCompletion?.(trace, purpose, dispatch)
        : bridge?.startBackgroundCompletion?.(trace, purpose);
    }
  } catch {}
  if (!observer && !end) {
    return run();
  }
  const execute = async () => {
    let failed = true;
    try {
      const result = await run();
      failed = isFailure?.(result) ?? false;
      return result;
    } finally {
      try {
        end?.(failed);
      } catch {}
    }
  };
  const flags = end && bridge && resolveExportedTraceContext(bridge, trace)?.traceFlags;
  return runWithDiagnosticSpanParent(
    trace,
    isValidDiagnosticTraceFlags(flags) ? flags : (trace.traceFlags ?? "01"),
    execute,
    observer ? "operation" : "caller",
  );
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
  purpose?: "postgres" | "mcp" | "node",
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
  if (
    !bridge &&
    trace?.spanId &&
    (hasInternalDiagnosticEventInterest("message.delivery.completed") ||
      hasInternalDiagnosticEventInterest("message.delivery.error"))
  ) {
    const sender = withSpanOrigin(
      { ...trace, parentKind: trace.parentKind ?? (trace.parentSpanId ? "local" : undefined) },
      true,
    );
    return runWithDiagnosticTraceContext(sender, run);
  }
  if (trace?.spanId && bridge) {
    if (resolveExportedTraceContext(bridge, trace)?.spanId) {
      return runWithDiagnosticTraceContext(trace, run);
    }
    let parent;
    try {
      parent = bridge.resolveDeliveryParent?.(trace);
    } catch {}
    if (parent === "retained") {
      return runWithDiagnosticTraceContext(trace, run);
    }
    if (parent === "invalidated") {
      return runWithDiagnosticTraceContext(createDiagnosticTraceContext(), run);
    }
  }
  return run();
}

export function captureNodeInvokeTraceparent(): string | undefined {
  const bridge = tracePropagationState.activeBridge;
  const active = getActiveDiagnosticTraceContext();
  return bridge && active
    ? formatDiagnosticTraceparent(resolveExportedTraceContext(bridge, active, "node"))
    : undefined;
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

type McpTraceScope = { owner?: DiagnosticTraceContext; subscription?: DiagnosticTraceContext };
const restoredMcpTrace = new AsyncContext<McpTraceScope>(Symbol.for("openclaw.restoredMcpTrace"));

export async function runWithMcpSubscriptionTrace<T>(
  trace: DiagnosticTraceContext,
  listen: () => Promise<T>,
): Promise<T> {
  const scope: McpTraceScope = { subscription: trace };
  try {
    return await restoredMcpTrace.run(scope, listen);
  } finally {
    scope.subscription = undefined;
  }
}

export function runWithRestoredMcpTrace<T>(
  trace: DiagnosticTraceContext | undefined,
  run: () => T,
): T {
  return restoredMcpTrace.run({ owner: trace }, () => runWithDiagnosticTraceContext(trace, run));
}

export function captureMcpRequestTrace() {
  const trace = getActiveDiagnosticTraceContext();
  const scope = restoredMcpTrace.getStore();
  return <T>(run: () => T): T =>
    restoredMcpTrace.run(scope, () => runWithDiagnosticTraceContext(trace, run));
}

export function getMcpTraceOwner(parent: DiagnosticTraceContext): DiagnosticTraceContext {
  const restored = restoredMcpTrace.getStore()?.owner;
  return restored && restored.traceId === parent.traceId && restored.spanId === parent.spanId
    ? restored
    : parent;
}

export const deferMcpToolSuccess = Symbol("deferMcpToolSuccess");

export type McpToolTraceOptions = {
  [deferMcpToolSuccess]?: (end: EndMcpRequest) => void;
};

export async function withMcpToolResultTrace<T>(
  run: (options: McpToolTraceOptions, rejectOutput: () => void) => Promise<T>,
): Promise<T> {
  let pending: EndMcpRequest | undefined;
  const rejectOutput = () => {
    pending?.({ type: "_OTHER" });
    pending = undefined;
  };
  try {
    const result = await run(
      {
        [deferMcpToolSuccess]: (end) => {
          pending = end;
        },
      },
      rejectOutput,
    );
    pending?.();
    return result;
  } catch (error) {
    rejectOutput();
    throw error;
  }
}

export function startDiagnosticMcpRequest(
  request: McpRequest,
  parent = getActiveDiagnosticTraceContext(),
) {
  const start = tracePropagationState.activeBridge?.startMcpRequest;
  if (!start || !parent?.spanId) {
    return undefined;
  }
  const trace = createChildDiagnosticTraceContext(parent);
  try {
    const end = start(trace, request, getMcpTraceOwner(parent));
    if (end) {
      return {
        trace,
        end(failure?: Parameters<EndMcpRequest>[0]) {
          try {
            end(failure);
          } catch {
            console.error("[diagnostic-trace-propagation] MCP span completion failed");
          }
        },
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function resolveSampledExport(trace: DiagnosticTraceContext | undefined, purpose?: "mcp") {
  const bridge = tracePropagationState.activeBridge;
  if (!bridge || !trace) {
    return undefined;
  }
  const exported = resolveExportedTraceContext(bridge, trace, purpose);
  if (
    exported?.exportEligible !== true ||
    !isValidDiagnosticTraceFlags(exported.traceFlags) ||
    (Number.parseInt(exported.traceFlags, 16) & 1) === 0
  ) {
    return undefined;
  }
  return exported;
}

export function captureMcpTrace(includeState: boolean, method?: string | null) {
  const scope = restoredMcpTrace.getStore();
  if (!includeState && scope) {
    return undefined;
  }
  const subscription = method === "subscriptions/listen" ? scope?.subscription : undefined;
  const exported = resolveSampledExport(
    subscription ?? getActiveDiagnosticTraceContext(),
    includeState ? "mcp" : undefined,
  );
  if (!exported) {
    return undefined;
  }
  const traceparent = formatDiagnosticTraceparent(exported);
  if (!traceparent) {
    return undefined;
  }
  const tracestate = includeState && exported.traceState;
  return { traceparent, ...(tracestate ? { tracestate } : {}) };
}

export function formatPropagatedDiagnosticTraceparent(
  traceContext: DiagnosticTraceContext | undefined,
  options?: { requireSampledExport: boolean },
): string | undefined {
  if (options?.requireSampledExport) {
    return formatDiagnosticTraceparent(resolveSampledExport(traceContext));
  }
  const bridge = tracePropagationState.activeBridge;
  return formatDiagnosticTraceparent(
    bridge && traceContext ? resolveExportedTraceContext(bridge, traceContext) : traceContext,
  );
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
