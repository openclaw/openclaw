import type {
  AgentLoopConfig,
  AgentMessage,
  AgentToolCall,
  AgentToolResult,
  AgentToolUpdateCallback,
  ToolResultContentSource,
} from "./types.js";

export type ObservedToolResultContentSource = ToolResultContentSource | "untrusted-memory";

/** Host-owned argument projection for repeat comparison only; never sent to a provider. */
export const internalToolRepeatArguments = Symbol("toolRepeatArguments");

type ToolRepeatArguments = (args: AgentToolCall["arguments"]) => AgentToolCall["arguments"];

export function getInternalToolRepeatArguments(tool: object): ToolRepeatArguments | undefined {
  // SAFETY: only host tool factories and their runtime adapters write this private symbol.
  return (tool as { [internalToolRepeatArguments]?: ToolRepeatArguments })[
    internalToolRepeatArguments
  ];
}

/** Runtime adapters reconstruct tool objects; keep this slot off data-only projections. */
export function copyInternalToolRepeatArguments(source: object, target: object): void {
  const project = getInternalToolRepeatArguments(source);
  if (project) {
    Object.assign(target, { [internalToolRepeatArguments]: project });
  }
}

type BeforeToolCall = NonNullable<AgentLoopConfig["beforeToolCall"]>;
const beforeToolCallHandlers = new WeakMap<BeforeToolCall, () => boolean>();

/** The session always installs a bridge, including when no extension handles tool calls. */
export function registerInternalBeforeToolCallBridge(
  hook: BeforeToolCall,
  hasHandlers: () => boolean,
): void {
  beforeToolCallHandlers.set(hook, hasHandlers);
}

export function hasEffectiveBeforeToolCall(hook: BeforeToolCall | undefined): boolean {
  // An arbitrary caller-supplied hook may use any argument to block an operation.
  return hook !== undefined && (beforeToolCallHandlers.get(hook)?.() ?? true);
}

type InternalToolRepeatPolicy = {
  enabled: boolean;
  onVerdict?: NonNullable<AgentLoopConfig["onToolRepeat"]>;
};
const toolRepeatPolicyByAgent = new WeakMap<object, InternalToolRepeatPolicy>();

export function setInternalToolRepeatPolicy(agent: object, policy: InternalToolRepeatPolicy): void {
  toolRepeatPolicyByAgent.set(agent, policy);
}

export function getInternalToolRepeatPolicy(agent: object): InternalToolRepeatPolicy | undefined {
  return toolRepeatPolicyByAgent.get(agent);
}

const pendingDeliveries = new Map<AgentMessage, () => void>();

export function observeInternalInputDelivery(message: AgentMessage, delivered: () => void) {
  pendingDeliveries.set(message, delivered);
  return () => {
    pendingDeliveries.delete(message);
  };
}

export function confirmInternalInputDelivery(
  source: readonly AgentMessage[],
  projected: readonly AgentMessage[],
) {
  if (pendingDeliveries.size === 0) {
    return;
  }
  for (const message of source) {
    const delivered = pendingDeliveries.get(message);
    if (!delivered) {
      continue;
    }
    const key = Reflect.get(message, "idempotencyKey");
    if (
      projected.some(
        (input) =>
          input === message ||
          (key && input.role === "user" && Reflect.get(input, "idempotencyKey") === key),
      )
    ) {
      delivered();
    }
  }
}

export type InternalBeforeRequestHook = (
  signal?: AbortSignal,
) => Promise<AgentMessage[] | undefined>;

const beforeRequestByOwner = new WeakMap<object, InternalBeforeRequestHook>();

export function setInternalBeforeRequest(
  owner: object,
  hook: InternalBeforeRequestHook | undefined,
): void {
  if (hook) {
    beforeRequestByOwner.set(owner, hook);
  } else {
    beforeRequestByOwner.delete(owner);
  }
}

export function getInternalBeforeRequest(owner: object): InternalBeforeRequestHook | undefined {
  return beforeRequestByOwner.get(owner);
}

type InternalToolTurnCompletionHook = NonNullable<AgentLoopConfig["completesToolTurn"]>;

const toolTurnCompletionByAgent = new WeakMap<object, InternalToolTurnCompletionHook>();
const toolTurnInputScopeByHook = new WeakMap<InternalToolTurnCompletionHook, object>();

export function getInternalToolTurnInputScope(hook: InternalToolTurnCompletionHook): object {
  let scope = toolTurnInputScopeByHook.get(hook);
  if (!scope) {
    scope = {};
    toolTurnInputScopeByHook.set(hook, scope);
  }
  return scope;
}

export function commitInternalToolTurnInput(
  hook: InternalToolTurnCompletionHook | undefined,
): void {
  if (hook) {
    toolTurnInputScopeByHook.set(hook, {});
  }
}

type SteeringPreparation = (
  signal: AbortSignal,
  batchStartedAt: number,
) => Promise<((accepted: boolean) => void) | undefined>;
const steeringPreparations = new WeakMap<AgentMessage, SteeringPreparation>();

export function setInternalSteeringPreparation(
  message: AgentMessage,
  prepare: SteeringPreparation,
): void {
  steeringPreparations.set(message, prepare);
}

export function hasInternalSteeringPreparation(message: AgentMessage): boolean {
  return steeringPreparations.has(message);
}

export function prepareInternalSteeringMessage(
  message: AgentMessage,
  signal: AbortSignal,
  batchStartedAt: number,
) {
  const prepare = steeringPreparations.get(message);
  return prepare?.(signal, batchStartedAt).then((finish) => (accepted: boolean) => {
    if (accepted) {
      steeringPreparations.delete(message);
    }
    finish?.(accepted);
  });
}

type InternalSteeringGetter = NonNullable<AgentLoopConfig["getSteeringMessages"]>;
type InternalSyncSteeringGetter = () => AgentMessage[];
const syncSteeringGetterByCallback = new WeakMap<
  InternalSteeringGetter,
  InternalSyncSteeringGetter
>();

export type InternalSteeringQueueObserver = {
  peek: () => readonly AgentMessage[];
  hasInterruptingInput?: () => boolean;
  hasPendingInput?: () => boolean;
  drainContext?: () => AgentMessage[];
  reserve: (messages: readonly AgentMessage[]) => () => void;
  onChange?: () => void;
  subscribe?: (listener: () => void) => () => void;
};
const steeringQueueObserverByCallback = new WeakMap<
  InternalSteeringGetter,
  InternalSteeringQueueObserver
>();

export type InternalToolExecutionPreparation =
  | {
      kind: "immediate";
      outcome:
        | { kind: "result"; result: AgentToolResult<unknown>; isError: boolean }
        | { kind: "error"; error: unknown };
      dispose: () => void;
    }
  | {
      kind: "ready";
      args: unknown;
      hookAdjustment?: { input: unknown; output: unknown };
      execute: (onImplementationStart?: () => void) => Promise<AgentToolResult<unknown>>;
      dispose: () => void;
    };

export type InternalToolExecutionPreparer = (params: {
  toolCallId: string;
  args: unknown;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
  executionArgs?: unknown[];
}) => Promise<InternalToolExecutionPreparation>;

const toolExecutionPreparerByTool = new WeakMap<object, InternalToolExecutionPreparer>();

type InternalToolResultAcknowledgement = () => void;
const toolResultAcknowledgementByValue = new WeakMap<object, InternalToolResultAcknowledgement>();
const toolResultProvenanceByValue = new WeakMap<object, object>();
const toolResultContentSourceByValue = new WeakMap<object, ObservedToolResultContentSource>();

function copyInternalSlot<T>(slots: WeakMap<object, T>, source: object, target: object): void {
  const value = slots.get(source);
  if (value) {
    slots.set(target, value);
  }
}

export function setInternalToolTurnCompletion(
  agent: object,
  hook: InternalToolTurnCompletionHook | undefined,
): void {
  if (hook) {
    toolTurnCompletionByAgent.set(agent, hook);
  } else {
    toolTurnCompletionByAgent.delete(agent);
  }
}

export function getInternalToolTurnCompletion(
  agent: object,
): InternalToolTurnCompletionHook | undefined {
  return toolTurnCompletionByAgent.get(agent);
}

export function attachInternalSyncSteeringGetter(
  callback: InternalSteeringGetter,
  syncGetter: InternalSyncSteeringGetter,
  observer?: InternalSteeringQueueObserver,
): InternalSteeringGetter {
  syncSteeringGetterByCallback.set(callback, syncGetter);
  attachInternalSteeringQueueObserver(callback, observer);
  return callback;
}

export function attachInternalSteeringQueueObserver(
  callback: InternalSteeringGetter,
  observer: InternalSteeringQueueObserver | undefined,
): void {
  if (observer) {
    steeringQueueObserverByCallback.set(callback, observer);
  }
}

export function getInternalSteeringQueueObserver(
  callback: InternalSteeringGetter | undefined,
): InternalSteeringQueueObserver | undefined {
  return callback ? steeringQueueObserverByCallback.get(callback) : undefined;
}

export function getInternalSyncSteeringGetter(
  callback: InternalSteeringGetter,
): InternalSyncSteeringGetter | undefined {
  return syncSteeringGetterByCallback.get(callback);
}

export function attachInternalToolExecutionPreparer<T extends object>(
  tool: T,
  preparer: InternalToolExecutionPreparer,
): T {
  toolExecutionPreparerByTool.set(tool, preparer);
  return tool;
}

export function getInternalToolExecutionPreparer(
  tool: object,
): InternalToolExecutionPreparer | undefined {
  return toolExecutionPreparerByTool.get(tool);
}

export function copyInternalToolExecutionPreparer<T extends object>(source: object, target: T): T {
  copyInternalSlot(toolExecutionPreparerByTool, source, target);
  return target;
}

export function attachInternalToolResultAcknowledgement<T extends object>(
  value: T,
  acknowledge: InternalToolResultAcknowledgement,
): T {
  toolResultAcknowledgementByValue.set(value, acknowledge);
  return value;
}

export function attachInternalToolResultProvenance<T extends object>(
  value: T,
  provenance: object | undefined,
): T {
  if (provenance) {
    toolResultProvenanceByValue.set(value, provenance);
  } else {
    toolResultProvenanceByValue.delete(value);
  }
  return value;
}

export function getInternalToolResultProvenance(value: object): object | undefined {
  return toolResultProvenanceByValue.get(value);
}

export function attachInternalToolResultContentSource<T extends object>(
  value: T,
  source: ObservedToolResultContentSource,
): T {
  toolResultContentSourceByValue.set(value, source);
  return value;
}

export function getInternalToolResultContentSource(
  value: unknown,
): ObservedToolResultContentSource | undefined {
  return typeof value === "object" && value !== null
    ? toolResultContentSourceByValue.get(value)
    : undefined;
}

export function copyInternalToolResultState<T extends object>(source: object, target: T): T {
  copyInternalSlot(toolResultAcknowledgementByValue, source, target);
  copyInternalSlot(toolResultProvenanceByValue, source, target);
  copyInternalSlot(toolResultContentSourceByValue, source, target);
  return target;
}

export function acknowledgeInternalToolResult(value: object): void {
  const acknowledge = toolResultAcknowledgementByValue.get(value);
  if (!acknowledge) {
    return;
  }
  toolResultAcknowledgementByValue.delete(value);
  acknowledge();
}
