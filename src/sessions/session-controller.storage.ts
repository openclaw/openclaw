import type { Deferred } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  ReplyMessageInjectionAttempt,
  ReplyOperation,
  SessionControllerEntry,
  SessionControllerInput,
  ReplyOperationAdmission,
  ReplyOperationAfterClear,
  ReplyOperationSuccessorBarrierGroup,
} from "./session-controller.contracts.js";
import type { RpcSourceRef } from "./session-controller.rpc-sources.types.js";
const controllerState = resolveGlobalSingleton(Symbol.for("openclaw.sessionControllers"), () => ({
  controllers: new Map<string, SessionControllerEntry>(),
  entriesByAlias: new Map<string, Set<SessionControllerEntry>>(),
  entriesByStore: new Map<string, Set<SessionControllerEntry>>(),
  protectionReleaseListeners: new Map<string, Set<() => void>>(),
  protocolInputs: new Map<string, Set<SessionControllerInput>>(),
  rpcSourcesByRunId: new Map<string, Set<RpcSourceRef>>(),
  rpcSourcesByOwner: new Map<SessionControllerEntry, Map<RpcSourceRef, string>>(),
  rpcSourceRemovalByRef: new WeakMap<RpcSourceRef, () => void>(),
  entryByOperation: new WeakMap<ReplyOperation, SessionControllerEntry>(),
  lifecycleAdmissionByOperation: new WeakMap<ReplyOperation, ReplyOperationAdmission>(),
  evictOperationByOperation: new WeakMap<ReplyOperation, () => void>(),
  executionStartedOperations: new WeakSet<ReplyOperation>(),
  backendRunIdsByOperation: new WeakMap<ReplyOperation, Set<string>>(),
  operationsByUpstreamAbortSignal: new WeakMap<AbortSignal, ReplyOperation>(),
  producerCompletionByOperation: new WeakMap<ReplyOperation, Promise<unknown>>(),
  backendReadyByOperation: new WeakMap<ReplyOperation, Deferred>(),
  deliveryStopByOperation: new WeakMap<ReplyOperation, AbortController>(),
  messageAdmissionsByAttachment: new WeakMap<object, Map<string, ReplyMessageInjectionAttempt>>(),
  afterClearByOperation: new WeakMap<ReplyOperation, ReplyOperationAfterClear>(),
  successorBarrierStartsByOperation: new WeakMap<ReplyOperation, Set<() => void>>(),
  successorBarrierGroupsByOperation: new WeakMap<
    ReplyOperation,
    Set<ReplyOperationSuccessorBarrierGroup>
  >(),
}));
export const sessionControllers = controllerState.controllers;
export const sessionControllerEntriesByAlias = controllerState.entriesByAlias;
export const sessionControllerEntriesByStore = controllerState.entriesByStore;
export const sessionControllerProtectionReleaseListeners =
  controllerState.protectionReleaseListeners;
export const protocolInputs = controllerState.protocolInputs;
export function indexProtocolInput(input: SessionControllerInput): void {
  const id = input.protocolRunId;
  if (id !== undefined) {
    const inputs = protocolInputs.get(id) ?? new Set<SessionControllerInput>();
    inputs.add(input);
    protocolInputs.set(id, inputs);
  }
}
export function unindexProtocolInput(input: SessionControllerInput): void {
  const id = input.protocolRunId;
  if (id !== undefined) {
    const inputs = protocolInputs.get(id);
    if (inputs?.delete(input) && !inputs.size) {
      protocolInputs.delete(id);
    }
  }
}
export const rpcSourcesByRunId = controllerState.rpcSourcesByRunId;
export const rpcSourcesByOwner = controllerState.rpcSourcesByOwner;
export const rpcSourceRemovalByRef = controllerState.rpcSourceRemovalByRef;
export function getReplyDeliveryStop(operation: ReplyOperation): AbortController {
  const stop = controllerState.deliveryStopByOperation.get(operation) ?? new AbortController();
  controllerState.deliveryStopByOperation.set(operation, stop);
  return stop;
}
export const controllerEntryByOperation = controllerState.entryByOperation;
export const lifecycleAdmissionByOperation = controllerState.lifecycleAdmissionByOperation;

export const evictReplyOperationByOperation = controllerState.evictOperationByOperation;
export const executionStartedOperations = controllerState.executionStartedOperations;
export const backendRunIdsByOperation = controllerState.backendRunIdsByOperation;
export const operationsByUpstreamAbortSignal = controllerState.operationsByUpstreamAbortSignal;
export const producerCompletionByOperation = controllerState.producerCompletionByOperation;
export const backendReadyByOperation = controllerState.backendReadyByOperation;
export const messageAdmissionsByAttachment = controllerState.messageAdmissionsByAttachment;
export const afterClearByOperation = controllerState.afterClearByOperation;
export const successorBarrierStartsByOperation = controllerState.successorBarrierStartsByOperation;
export const successorBarrierGroupsByOperation = controllerState.successorBarrierGroupsByOperation;

if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
  Object.assign(globalThis, {
    [Symbol.for("openclaw.sessionControllerTestApi")]: {
      resetSessionControllerForTest(): void {
        for (const entry of controllerState.controllers.values()) {
          entry.active?.watchdog.close();
          for (const operation of entry.lifecycle?.operations ?? []) {
            operation.watchdog.close();
          }
          for (const waiter of entry.waiters) {
            waiter.finish(false);
          }
        }
        controllerState.controllers.clear();
        controllerState.entriesByAlias.clear();
        controllerState.entriesByStore.clear();
        controllerState.protocolInputs.clear();
        controllerState.rpcSourcesByRunId.clear();
        controllerState.rpcSourcesByOwner.clear();
      },
    },
  });
}
