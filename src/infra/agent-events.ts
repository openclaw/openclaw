import { isDefinitiveRunLifecycle } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  getAgentEventExecutionContext,
  recordAgentEventRouting,
} from "./agent-event-execution-context.js";
import { hasInvalidLifecycleStartTimestamp } from "./agent-event-lifecycle.js";
import { getAgentEventState, resolveAgentEventRouting } from "./agent-event-routing.js";
import type {
  AgentAssistantProjection,
  AgentAssistantSourceReceipt,
  AgentEventPayload,
  AgentEventRuntimePayload,
  AgentEventListener,
  AgentEventRegistration,
  AgentEventState,
  CaptureAgentEventDelivery,
  AgentTerminalEventData,
  AgentTerminalEventReservation,
} from "./agent-events.types.js";
import { createAgentRunStaleLifecycleError } from "./agent-lifecycle-error.js";
import {
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
  listAgentRunsForSession,
  recordAgentRunModel,
  registerAgentRunSequenceResetHandler,
  resetAgentRunRegistryForTest,
  rotateAgentRunRegistryLifecycleGeneration,
} from "./agent-run-registry.js";
import type { AgentRunContext } from "./agent-run-registry.types.js";
import { captureAgentRunTerminalPersistence } from "./agent-run-terminal-writes.js";
import { recordAgentRunOutputTokens } from "./agent-run-usage.js";

export type {
  AgentApprovalEventData,
  AgentAssistantProjection,
  AgentAssistantSourceReceipt,
  AgentEventPayload,
  AgentEventRuntimePayload,
  AgentEventStream,
} from "./agent-events.types.js";

const AGENT_EVENT_ROUTING_FIELDS = [
  ["controlUiVisible", "isControlUiVisible"],
  ["projectSessionLifecycle", "projectSessionLifecycle"],
  ["preserveSessionActivity", "preserveSessionActivity"],
  ["projectSessionMessages", "projectSessionMessages"],
  ["mainSessionRestartRecovery", "mainSessionRestartRecovery"],
  ["verboseLevel", "verboseLevel"],
  ["registeredAt", "registeredAt"],
] as const;

export function bindAgentAssistantSource(
  message: object,
  source: AgentAssistantSourceReceipt,
): void {
  (getAgentEventState().assistantSources ??= new WeakMap()).set(message, source);
}

export function readAgentAssistantSource(
  message: unknown,
): AgentAssistantSourceReceipt | undefined {
  return message && typeof message === "object"
    ? getAgentEventState().assistantSources?.get(message)
    : undefined;
}

registerAgentRunSequenceResetHandler((runId) => {
  const state = getAgentEventState();
  state.runs.delete(runId);
  state.execAuditSequences?.delete(runId);
});

export function withAgentRunLifecycleGeneration<T>(lifecycleGeneration: string, run: () => T): T {
  const storage = getAgentEventExecutionContext();
  const parent = storage.getStore();
  const onceByRun =
    parent?.lifecycleGeneration === lifecycleGeneration ? parent.onceByRun : new Map();
  const routingByRun = new Map(parent?.routingByRun);
  return storage.run({ lifecycleGeneration, onceByRun, routingByRun }, run);
}

export function reserveAgentTerminalEvent(
  identity: Omit<AgentEventPayload, "seq" | "ts" | "stream" | "data">,
): AgentTerminalEventReservation {
  const { runId } = identity;
  const context = getAgentRunContext(runId);
  const terminalPersistence = captureAgentRunTerminalPersistence(runId);
  return withAgentRunLifecycleGeneration(captureAgentRunLifecycleGeneration(runId), () => {
    if (context) {
      recordAgentEventRouting(runId, context);
    }
    const resolved = resolveAgentEventRouting(identity);
    if (!resolved) {
      return { publish: () => {}, release: () => {} };
    }
    const state = getAgentEventState();
    const runState = resolved.routing?.eventState ?? state.runs.get(runId) ?? { seq: 0 };
    const publication = Symbol("agent terminal publication");
    runState.terminalPublication ??= publication;
    if (!state.runs.has(runId)) {
      state.runs.set(runId, runState);
    }
    const storage = getAgentEventExecutionContext();
    const scope = storage.getStore()!;
    let pending = true;
    return {
      publish: (data: AgentTerminalEventData) => {
        if (pending) {
          pending = false;
          storage.run(scope, () =>
            dispatchAgentEvent(
              { ...identity, stream: "lifecycle", data },
              undefined,
              undefined,
              publication,
              undefined,
              undefined,
              terminalPersistence,
            ),
          );
        }
      },
      release: () => {
        if (!pending) {
          return;
        }
        pending = false;
        if (runState.terminalPublication === publication) {
          delete runState.terminalPublication;
        }
      },
    };
  });
}

export function runOncePerAgentRun<T>(runId: string, operation: string, run: () => Promise<T>) {
  const context = getAgentEventExecutionContext().getStore();
  if (!context) {
    return run();
  }
  const key = `${operation}:${runId}`;
  const existing = context.onceByRun.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const pending = Promise.resolve().then(run);
  context.onceByRun.set(key, pending);
  return pending;
}

export function getAgentEventLifecycleGeneration(): string {
  return getAgentRunLifecycleGeneration();
}

export function isAgentEventLifecycleGenerationCurrent(lifecycleGeneration: string): boolean {
  return lifecycleGeneration === getAgentRunLifecycleGeneration();
}

export function registerAgentEventLifecycleRotationHandler(
  key: string,
  handler: (lifecycleGeneration: string) => void,
): () => void {
  const state = getAgentEventState();
  const handlers =
    state.lifecycleRotationHandlers ??
    (state.lifecycleRotationHandlers = new Map<string, (lifecycleGeneration: string) => void>());
  handlers.set(key, handler);
  return () => {
    if (handlers.get(key) === handler) {
      handlers.delete(key);
    }
  };
}

export function assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration: string): void {
  if (isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
    return;
  }
  throw createAgentRunStaleLifecycleError();
}

export function captureAgentRunLifecycleGeneration(runId: string): string {
  return (
    getAgentEventExecutionContext().getStore()?.lifecycleGeneration ??
    getAgentRunContext(runId)?.lifecycleGeneration ??
    getAgentRunLifecycleGeneration()
  );
}

export function rotateAgentEventLifecycleGeneration(): string {
  const state = getAgentEventState();
  const lifecycleGeneration = rotateAgentRunRegistryLifecycleGeneration();
  const errors: unknown[] = [];
  notifyListeners(state.lifecycleRotationHandlers?.values() ?? [], lifecycleGeneration, (error) =>
    errors.push(error),
  );
  if (errors.length > 0) {
    throw new AggregateError(errors, "Failed to retire stale agent lifecycle owners");
  }
  return lifecycleGeneration;
}

const MAX_EXECUTION_ACTIVITY_ITEMS = 64;
const MAX_EXECUTION_ACTIVITY_ID_LENGTH = 256;
const MAX_EXECUTION_TOOL_NAME_LENGTH = 120;

function activityId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const id = value.trim();
  return id && id.length <= MAX_EXECUTION_ACTIVITY_ID_LENGTH ? id : undefined;
}

function recordExecutionActivity(
  context: AgentRunContext,
  event: Omit<AgentEventPayload, "seq" | "ts">,
): void {
  if (
    (event.sessionKey && context.sessionKey && event.sessionKey !== context.sessionKey) ||
    (event.sessionId && context.sessionId && event.sessionId !== context.sessionId)
  ) {
    return;
  }
  const { stream, data } = event;
  if (stream === "lifecycle" && (data.phase === "end" || data.phase === "error")) {
    context.executionActivity = undefined;
    return;
  }
  const approval = stream === "execution" && isRecord(data.approval) ? data.approval : undefined;
  const approvalId = activityId(
    approval?.id ?? (stream === "lifecycle" ? data.approvalId : undefined),
  );
  const approvalState =
    approval?.state ??
    (data.phase === "waiting-approval"
      ? "pending"
      : data.phase === "approval-resolved"
        ? "resolved"
        : undefined);
  if (approvalId && (approvalState === "pending" || approvalState === "resolved")) {
    const activity = (context.executionActivity ??= { tools: [], pendingApprovalIds: [] });
    if (approvalState === "pending" && !activity.pendingApprovalIds.includes(approvalId)) {
      if (activity.pendingApprovalIds.length < MAX_EXECUTION_ACTIVITY_ITEMS) {
        activity.pendingApprovalIds.push(approvalId);
      } else {
        activity.approvalOverflow = true;
      }
    } else if (approvalState === "resolved") {
      activity.pendingApprovalIds = activity.pendingApprovalIds.filter((id) => id !== approvalId);
    }
    return;
  }
  if (
    stream === "execution" &&
    (data.state === "running" || data.state === "waiting" || data.state === "unknown")
  ) {
    const sourceId = activityId(data.sourceId);
    const previous = context.executionActivity?.execution;
    if (data.invalidate === true && (!sourceId || previous?.sourceId !== sourceId)) {
      return;
    }
    const activity = (context.executionActivity ??= { tools: [], pendingApprovalIds: [] });
    const id = activityId(data.executionId);
    if (
      data.state === "unknown" ||
      (sourceId && previous?.sourceId !== sourceId) ||
      (id && previous?.id !== id)
    ) {
      activity.tools = [];
    }
    const kind = isRecord(data.wait) ? data.wait.kind : undefined;
    const wait =
      kind === "approval" ||
      kind === "user_input" ||
      kind === "agent_messages" ||
      kind === "children"
        ? kind
        : "external";
    activity.execution = {
      state: data.state,
      sourceId: sourceId ?? previous?.sourceId,
      id: id ?? previous?.id,
      ...(data.state === "waiting" ? { wait } : {}),
    };
    return;
  }
  if (stream !== "tool") {
    return;
  }
  const toolCallId = activityId(data.toolCallId);
  if (!toolCallId) {
    return;
  }
  const existing = context.executionActivity;
  if (data.phase === "result" || data.phase === "end") {
    if (existing) {
      existing.tools = existing.tools.filter((tool) => tool.id !== toolCallId);
    }
    return;
  }
  if (data.phase !== "start" || typeof data.name !== "string" || !data.name.trim()) {
    return;
  }
  const activity = (context.executionActivity ??= { tools: [], pendingApprovalIds: [] });
  const tool = {
    id: toolCallId,
    name: truncateUtf16Safe(data.name.trim(), MAX_EXECUTION_TOOL_NAME_LENGTH),
  };
  const index = activity.tools.findIndex((current) => current.id === toolCallId);
  if (index >= 0) {
    activity.tools[index] = tool;
  } else if (activity.tools.length < MAX_EXECUTION_ACTIVITY_ITEMS) {
    activity.tools.push(tool);
  }
}

function recordOpenText(
  context: AgentRunContext,
  { stream, data }: Omit<AgentEventPayload, "seq" | "ts">,
): void {
  const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
  if (stream === "assistant") {
    if (typeof data.completedText === "string") {
      context.openText = undefined;
      return;
    }
    const text = data.delta || data.text;
    if (typeof text === "string" && text.trim()) {
      context.openText = { itemId };
    }
  } else if (stream === "item" && data.kind === "preamble") {
    context.openText = data.phase === "end" ? undefined : { itemId };
  } else if (
    stream === "lifecycle"
      ? data.phase === "start" || data.phase === "end" || data.phase === "error"
      : (stream === "tool" || stream === "item") && data.phase === "start"
  ) {
    context.openText = undefined;
  }
}

/** For runtimes that hold text back until they know whether it is commentary or an answer. */
export function markAgentRunTextOpen(runId: string): void {
  const context = getAgentRunContext(runId);
  if (context) {
    context.openText = {};
  }
}

type AgentEventInput = Omit<AgentEventPayload, "seq" | "ts"> &
  Pick<AgentEventRuntimePayload, "assistantAppendBase" | "replayAdmissionConflict">;

function enrichAgentEvent(
  state: AgentEventState,
  event: AgentEventInput,
  claimId?: string,
  expectedContext?: AgentRunContext,
  reservedPublication?: symbol,
  assistantSource?: AgentAssistantSourceReceipt,
  assistantProjection?: AgentAssistantProjection,
  terminalPersistence?: AgentEventRuntimePayload["terminalPersistence"],
): AgentEventRuntimePayload | undefined {
  const resolved = resolveAgentEventRouting(event, claimId, expectedContext);
  if (!resolved || hasInvalidLifecycleStartTimestamp(event.stream, event.data)) {
    return undefined;
  }
  const { context, routing, capturedOwner, ownedLifecycleGeneration, currentLifecycleGeneration } =
    resolved;
  if (event.stream === "lifecycle" && event.data.phase === "model") {
    if (!context || (claimId === undefined && (expectedContext ?? capturedOwner) !== context)) {
      return undefined;
    }
    const { provider, model } = event.data;
    if (provider === null && model === null) {
      recordAgentRunModel(event.runId, undefined);
    } else if (
      typeof provider === "string" &&
      provider.trim() &&
      typeof model === "string" &&
      model.trim()
    ) {
      recordAgentRunModel(event.runId, { provider, model });
    } else {
      return undefined;
    }
  }
  const runState = routing?.eventState ?? state.runs.get(event.runId) ?? { seq: 0 };
  let data = event.data;
  if (routing && event.stream === "lifecycle") {
    if (routing.completionSource) {
      data = { ...data, completionSource: routing.completionSource };
    }
    if (data.phase === "start") {
      if (context) {
        context.lifecycleStartedAt = data.startedAt as number;
      }
    } else if (
      (data.phase === "end" || data.phase === "error") &&
      data.startedAt === undefined &&
      routing.lifecycleStartedAt !== undefined
    ) {
      data = { ...data, startedAt: routing.lifecycleStartedAt };
    }
  }
  let nextSeq: number;
  if (event.stream === "exec_audit") {
    const sequences = (state.execAuditSequences ??= new Map());
    nextSeq = (sequences.get(event.runId) ?? 0) + 1;
    sequences.set(event.runId, nextSeq);
  } else {
    if (context) {
      recordAgentEventRouting(event.runId, context);
    }
    nextSeq = Math.max(runState.seq, state.runs.get(event.runId)?.seq ?? 0) + 1;
    runState.seq = nextSeq;
    state.runs.set(event.runId, runState);
    if (context) {
      context.lastActiveAt = Date.now();
      recordExecutionActivity(context, event);
      recordOpenText(context, event);
    }
  }
  const isControlUiVisible = routing?.isControlUiVisible ?? true;
  const eventSessionKey =
    typeof event.sessionKey === "string" && event.sessionKey.trim() ? event.sessionKey : undefined;
  const deliverySessionKey =
    claimId !== undefined
      ? (eventSessionKey ?? routing?.sessionKey)
      : !isControlUiVisible && event.stream !== "lifecycle"
        ? routing?.sessionKey
        : undefined;
  const preserveSessionKey = isControlUiVisible || event.stream === "lifecycle";
  const sessionKey = preserveSessionKey ? (eventSessionKey ?? routing?.sessionKey) : undefined;
  const sessionId =
    event.stream === "lifecycle" ? (event.sessionId ?? routing?.sessionId) : event.sessionId;
  const lifecycleGeneration =
    event.stream === "lifecycle"
      ? (ownedLifecycleGeneration ?? currentLifecycleGeneration)
      : ownedLifecycleGeneration;
  const agentId = event.agentId ?? routing?.agentId;
  const enriched: AgentEventRuntimePayload = {
    ...event,
    data,
    sessionKey,
    ...(sessionId ? { sessionId } : {}),
    ...(agentId ? { agentId } : {}),
    seq: nextSeq,
    ts: Date.now(),
  };
  Reflect.deleteProperty(enriched, "execSourceRunId");
  if (event.stream === "lifecycle") {
    const publication = reservedPublication ?? Symbol("agent lifecycle publication");
    let consumed = false;
    Object.defineProperty(enriched, "admitLifecyclePublication", {
      value: () => {
        if (
          consumed ||
          (runState.terminalPublication && runState.terminalPublication !== publication)
        ) {
          return false;
        }
        consumed = true;
        if (isDefinitiveRunLifecycle({ phase: data.phase, data })) {
          runState.terminalPublication = publication;
        }
        return true;
      },
    });
  }
  const metadata: PropertyDescriptor = {
    value:
      terminalPersistence ??
      (event.stream === "lifecycle" && isDefinitiveRunLifecycle({ phase: data.phase, data })
        ? captureAgentRunTerminalPersistence(event.runId, context ?? capturedOwner)
        : undefined),
    enumerable: false,
  };
  Object.defineProperty(enriched, "terminalPersistence", metadata);
  if (event.replayAdmissionConflict) {
    metadata.value = true;
    Object.defineProperty(enriched, "replayAdmissionConflict", metadata);
  }
  metadata.value = assistantSource;
  Object.defineProperty(enriched, "assistantSource", metadata);
  metadata.value = assistantProjection;
  Object.defineProperty(enriched, "assistantProjection", metadata);
  if ("assistantAppendBase" in event) {
    metadata.value = event.assistantAppendBase;
    metadata.writable = metadata.configurable = false;
    Object.defineProperty(enriched, "assistantAppendBase", metadata);
  }
  if (
    context?.execSourceRunId &&
    event.stream === "lifecycle" &&
    data.phase === "start" &&
    sessionKey &&
    agentId === context.agentId &&
    listAgentRunsForSession({ sessionKey, sessionId }).some(
      ({ runId }) => getAgentRunContext(runId) === context,
    )
  ) {
    metadata.value = context.execSourceRunId;
    Object.defineProperty(enriched, "execSourceRunId", metadata);
  }
  if (lifecycleGeneration) {
    metadata.value = lifecycleGeneration;
    Object.defineProperty(enriched, "lifecycleGeneration", metadata);
  }
  for (const [key, source] of AGENT_EVENT_ROUTING_FIELDS) {
    const value = routing?.[source];
    if (value !== undefined) {
      metadata.value = value;
      Object.defineProperty(enriched, key, metadata);
    }
  }
  if (claimId !== undefined) {
    metadata.value = claimId;
    Object.defineProperty(enriched, "contextClaimId", metadata);
  }
  if (deliverySessionKey) {
    metadata.value = deliverySessionKey;
    Object.defineProperty(enriched, "deliverySessionKey", metadata);
  }
  return enriched;
}

function dispatchAgentEvent(
  event: AgentEventInput,
  claimId?: string,
  expectedContext?: AgentRunContext,
  reservedPublication?: symbol,
  assistantSource?: AgentAssistantSourceReceipt,
  assistantProjection?: AgentAssistantProjection,
  terminalPersistence?: AgentEventRuntimePayload["terminalPersistence"],
): boolean {
  const state = getAgentEventState();
  const enriched = enrichAgentEvent(
    state,
    event,
    claimId,
    expectedContext,
    reservedPublication,
    assistantSource,
    assistantProjection,
    terminalPersistence,
  );
  if (!enriched) {
    return false;
  }
  if (enriched.stream === "exec_audit") {
    notifyListeners([...state.auditListeners.exec], enriched);
    return true;
  }
  const global = state.listeners.registrations;
  const run = state.runListeners.get(enriched.runId)?.registrations;
  let deliveries: Map<AgentEventRegistration, () => boolean> | undefined;
  for (const registration of global) {
    try {
      if (registration.captureDelivery) {
        const isDeliveryCurrent = registration.captureDelivery(enriched);
        (deliveries ??= new Map()).set(registration, isDeliveryCurrent);
      }
    } catch {}
  }
  let globalIndex = 0;
  let runIndex = 0;
  while (true) {
    const globalRegistration = global[globalIndex];
    const runRegistration = run?.[runIndex];
    const registration =
      globalRegistration && (!runRegistration || globalRegistration.id < runRegistration.id)
        ? globalRegistration
        : runRegistration;
    if (!registration) {
      break;
    }
    if (registration === globalRegistration) {
      globalIndex++;
    } else {
      runIndex++;
    }
    try {
      if (!registration.active) {
        continue;
      }
      const isDeliveryCurrent = deliveries?.get(registration);
      if (!registration.captureDelivery) {
        registration.listener(enriched);
      } else if (isDeliveryCurrent?.()) {
        registration.listener(enriched, isDeliveryCurrent);
      }
    } catch {}
  }
  return true;
}

export function emitAgentEventIfCurrent(event: AgentEventInput): boolean {
  return dispatchAgentEvent(event);
}

export function emitAgentEventWithAssistantSourceIfCurrent(
  event: Omit<AgentEventPayload, "seq" | "ts">,
  assistantSource: AgentAssistantSourceReceipt | undefined,
  assistantProjection?: AgentAssistantProjection,
): boolean {
  return dispatchAgentEvent(
    event,
    undefined,
    undefined,
    undefined,
    assistantSource,
    assistantProjection,
  );
}

export function emitAgentRunOutputTokens(params: {
  runId: string;
  lifecycleGeneration: string;
  outputTokens: number;
  usageReport?: { state: "available" | "unavailable" };
  sessionKey?: string;
}): { outputTokens: number; usageReport?: { state: "available" | "unavailable" } } | undefined {
  return recordAgentRunOutputTokens({
    ...params,
    emit: (data) =>
      emitAgentEventIfCurrent({
        runId: params.runId,
        lifecycleGeneration: params.lifecycleGeneration,
        sessionKey: params.sessionKey,
        stream: "usage",
        data,
      }),
  });
}

export function emitAgentEvent(event: AgentEventInput) {
  emitAgentEventIfCurrent(event);
}

export function emitAgentEventForOwner(
  event: Omit<AgentEventPayload, "seq" | "ts">,
  claimId: string,
): boolean {
  return dispatchAgentEvent(event, claimId);
}

export function emitAgentEventForRunContext(
  event: Omit<AgentEventPayload, "seq" | "ts">,
  context: AgentRunContext,
): boolean {
  return dispatchAgentEvent(event, undefined, context);
}

export function emitAgentAuditEvent(
  event: Omit<AgentEventPayload, "seq" | "ts" | "stream"> & { stream: "lifecycle" },
) {
  const state = getAgentEventState();
  const enriched = enrichAgentEvent(state, event);
  if (enriched) {
    notifyListeners(state.auditListeners.lifecycle, enriched);
    const phase = event.data.phase;
    if ((phase === "end" || phase === "error") && !getAgentRunContext(event.runId)) {
      state.runs.delete(event.runId);
    }
  }
}

export function onAgentEvent(listener: (evt: AgentEventPayload) => void) {
  return registerAgentEventListener(listener);
}

export function onAgentRuntimeEvent(
  listener: AgentEventListener,
  captureDelivery?: CaptureAgentEventDelivery,
) {
  return registerAgentEventListener(listener, undefined, captureDelivery);
}

export function onAgentEventForRun(runId: string, listener: (evt: AgentEventPayload) => void) {
  return registerAgentEventListener(listener, runId);
}

function registerAgentEventListener(
  listener: AgentEventListener,
  runId?: string,
  captureDelivery?: CaptureAgentEventDelivery,
) {
  const state = getAgentEventState();
  const bucket =
    runId === undefined
      ? state.listeners
      : (state.runListeners.get(runId) ?? { registrations: [] });
  if (!bucket.registrations.some((registration) => registration.listener === listener)) {
    bucket.registrations = [
      ...bucket.registrations,
      { listener, id: state.nextListenerId++, captureDelivery, active: true },
    ];
    if (runId !== undefined) {
      state.runListeners.set(runId, bucket);
    }
  }
  return () => {
    bucket.registrations = bucket.registrations.filter((registration) => {
      if (registration.listener !== listener) {
        return true;
      }
      registration.active = false;
      return false;
    });
    if (
      runId !== undefined &&
      bucket.registrations.length === 0 &&
      state.runListeners.get(runId) === bucket
    ) {
      state.runListeners.delete(runId);
    }
  };
}

export function onAgentAuditEvent(listener: (evt: AgentEventPayload) => void) {
  return registerListener(getAgentEventState().auditListeners.lifecycle, listener);
}

export function resetAgentEventsForTest(options?: { preserveListeners?: boolean }) {
  const state = getAgentEventState();
  state.runs.clear();
  state.execAuditSequences?.clear();
  resetAgentRunRegistryForTest();
  if (!options?.preserveListeners) {
    for (const bucket of [state.listeners, ...state.runListeners.values()]) {
      for (const registration of bucket.registrations) {
        registration.active = false;
      }
      bucket.registrations = [];
    }
    state.runListeners.clear();
    state.auditListeners.lifecycle.clear();
    state.auditListeners.exec.clear();
  }
}
