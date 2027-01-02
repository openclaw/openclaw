import { AsyncContext } from "../shared/async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  formatDiagnosticTraceparent,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  isValidDiagnosticTraceFlags,
  runWithChildDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
  runWithDiagnosticSpanParent,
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

type TraceResolutionPurpose = "postgres" | "mcp" | "node" | "restart";
type PropagatedTraceContext = DiagnosticTraceContext & {
  readonly exportEligible?: boolean;
  readonly traceState?: string;
};
type ObserverPurpose = "session-observer" | "session-activity-summary";
type BackgroundCompletionPurpose = ObserverPurpose | "conversation-label" | "skill-diet";
type BackgroundOperation = BackgroundCompletionPurpose | "skill-workshop-review";
type ResolvedTurnTrace = { trace: DiagnosticTraceContext; traceFlags: string };
type CronTraceOutcome = "succeeded" | "failed" | "unknown" | "deferred";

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
  startCronRun?: (
    trace: DiagnosticTraceContext,
    startedAtMs: number,
    job: { id: string; name?: string },
  ) => ((outcome: CronTraceOutcome) => void) | undefined;
  recordCronFailure?: (
    trace: DiagnosticTraceContext,
    startedAtMs: number,
    durationMs: number,
    kind: "run" | "check",
    jobId: string,
  ) => void;
  startGatewayHttpSpan?: (
    trace: DiagnosticTraceContext,
    method: string,
    scheme: "http" | "https",
  ) => (statusCode?: number, failed?: boolean, route?: string) => void;
  postgresTraceComment?: boolean;
  shouldPrepareEvent?: (event: TEvent) => boolean;
  prepareEvent?: (event: TEvent, metadata: TMetadata) => void;
  resolveTraceContext: (
    traceContext: DiagnosticTraceContext,
    purpose?: TraceResolutionPurpose,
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
  generation?: symbol;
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

export type CronFailureOccurrence = {
  startedAt: number;
  endedAt: number;
  kind: "run" | "check";
};

type CronAttempt = {
  jobId: string;
  startedAtMs: number;
  root?: DiagnosticTraceContext;
  trace?: DiagnosticTraceContext;
};
const cronAttempt = new AsyncContext<CronAttempt>(Symbol.for("openclaw.cronAttemptTrace"));

export function runWithCronAttemptTrace<T>(jobId: string, startedAtMs: number, run: () => T): T {
  return hasDiagnosticTracePropagationConsumer()
    ? cronAttempt.run({ jobId, startedAtMs }, run)
    : run();
}

export function runWithCronExecutionTrace<T>(
  job: { id: string; displayName?: string },
  run: () => Promise<T>,
  classify: (result: T) => CronTraceOutcome,
): Promise<T> {
  const attempt = cronAttempt.getStore();
  const bridge = tracePropagationState.activeBridge;
  if (attempt?.jobId !== job.id || !bridge?.startCronRun) {
    return run();
  }
  const trace = createDiagnosticTraceContext();
  let end;
  try {
    end = bridge.startCronRun(trace, attempt.startedAtMs, { id: job.id, name: job.displayName });
  } catch {}
  if (!end) {
    return run();
  }
  attempt.root = trace;
  return runWithTracedOperation(trace, bridge, run, {
    end,
    classify,
    failure: "failed",
    logScope: "operation",
  });
}

export function getCronExecutionTrace(jobId: string) {
  const attempt = cronAttempt.getStore();
  return attempt?.jobId === jobId && attempt.root ? getActiveDiagnosticTraceContext() : undefined;
}

export function noteCronAttemptTrace(trace: DiagnosticTraceContext | undefined, jobId: string) {
  const attempt = cronAttempt.getStore();
  if (attempt?.jobId === jobId && trace?.spanId) {
    attempt.trace = trace;
  }
}

export function captureCronNoticeTrace(
  jobId: string,
  occurrence: CronFailureOccurrence | undefined,
) {
  const active = cronAttempt.getStore();
  const attempt =
    active?.jobId === jobId && active.startedAtMs === occurrence?.startedAt ? active : undefined;
  const parent = attempt?.trace;
  return <T>(run: () => T): T => {
    const bridge = tracePropagationState.activeBridge;
    if (!bridge || !occurrence) {
      return run();
    }
    const preferred = parent && resolveExportedTraceContext(bridge, parent);
    if (preferred?.spanId) {
      return runWithChildDiagnosticTraceContext(preferred, run);
    }
    const root = attempt?.root && resolveExportedTraceContext(bridge, attempt.root);
    if (occurrence.kind === "run" && root?.spanId) {
      return runWithChildDiagnosticTraceContext(root, run);
    }
    if (!bridge.recordCronFailure) {
      return run();
    }
    const { startedAt, endedAt, kind } = occurrence;
    const trace = root?.spanId
      ? createChildDiagnosticTraceContext(root)
      : createDiagnosticTraceContext();
    try {
      bridge.recordCronFailure(trace, startedAt, Math.max(0, endedAt - startedAt), kind, jobId);
    } catch {
      return run();
    }
    if (attempt) {
      attempt.trace = trace;
    }
    return runWithChildDiagnosticTraceContext(
      resolveExportedTraceContext(bridge, trace) ?? trace,
      run,
    );
  };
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
  return runWithTracedOperation(trace, bridge, run, {
    end,
    classify: (result) => isFailure?.(result) ?? false,
    failure: true,
    logScope: observer ? "operation" : "caller",
  });
}

function runWithTracedOperation<T, Outcome>(
  trace: DiagnosticTraceContext,
  bridge: RegisteredDiagnosticTracePropagationBridge | undefined,
  run: () => Promise<T>,
  options: {
    end: ((outcome: Outcome) => void) | undefined;
    classify: (result: T) => Outcome;
    failure: Outcome;
    logScope: "operation" | "caller";
  },
): Promise<T> {
  const { end, classify, failure, logScope } = options;
  const execute = async () => {
    let outcome = failure;
    try {
      const result = await run();
      outcome = classify(result);
      return result;
    } finally {
      try {
        end?.(outcome);
      } catch {}
    }
  };
  const flags = end && bridge && resolveExportedTraceContext(bridge, trace)?.traceFlags;
  return runWithDiagnosticSpanParent(
    trace,
    isValidDiagnosticTraceFlags(flags) ? flags : (trace.traceFlags ?? "01"),
    execute,
    logScope,
  );
}

export function hasDiagnosticTracePropagationConsumer(): boolean {
  return tracePropagationState.activeBridge?.prepareEvent !== undefined;
}

export function getDiagnosticTraceGeneration(): symbol | undefined {
  return hasDiagnosticTracePropagationConsumer()
    ? (tracePropagationState.generation ??= Symbol("diagnosticTraceGeneration"))
    : undefined;
}

export function startDiagnosticGatewayHttpSpan(
  trace: DiagnosticTraceContext,
  method: string,
  scheme: "http" | "https",
) {
  try {
    const end = tracePropagationState.activeBridge?.startGatewayHttpSpan?.(trace, method, scheme);
    if (end) {
      return (...args: Parameters<typeof end>) => {
        try {
          end(...args);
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
    state.generation = undefined;
  }
  return () => {
    if (!state.bridges.delete(registered) || state.activeBridge !== registered) {
      return;
    }
    state.activeBridge = undefined;
    state.generation = undefined;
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
  purpose?: TraceResolutionPurpose,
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
  return exported && withSpanOrigin(freezeDiagnosticTraceContext(exported), "remote");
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

function resolveSampledExport(
  trace: DiagnosticTraceContext | undefined,
  purpose?: "mcp" | "restart",
) {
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

export function captureRestartTraceparent(trace: DiagnosticTraceContext | undefined) {
  return formatDiagnosticTraceparent(resolveSampledExport(trace, "restart"));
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
  tracePropagationState.generation = undefined;
}
