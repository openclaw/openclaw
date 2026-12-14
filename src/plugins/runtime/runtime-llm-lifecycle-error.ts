import {
  isPreparedModelRuntimePluginLifecycleFailure,
  PreparedModelRuntimeOwnerNotPublishedError,
} from "../../agents/prepared-model-runtime.errors.js";
import { AsyncWorkScopeClosedError } from "../../shared/async-work-scope.js";
import { PluginInventoryRetiredError } from "../plugin-instance-error.js";
import {
  createLlmCompleteError,
  createLlmCompletionAbortedError,
  isLlmOperatorAuthorizationError,
} from "./runtime-llm-error.js";

export function isLlmRuntimeLifecycleFailure(error: unknown): error is Error {
  return (
    error instanceof AsyncWorkScopeClosedError ||
    error instanceof PluginInventoryRetiredError ||
    isPreparedModelRuntimePluginLifecycleFailure(error) ||
    (error instanceof PreparedModelRuntimeOwnerNotPublishedError && error.admissionBlocked)
  );
}

export function mapLlmPreparationError(error: unknown, signal?: AbortSignal): unknown {
  if (isLlmOperatorAuthorizationError(error)) {
    return error;
  }
  if (isLlmRuntimeLifecycleFailure(error)) {
    return createLlmCompleteError("LLM_RUNTIME_LIFECYCLE", error.message, error);
  }
  return signal?.aborted ? createLlmCompletionAbortedError(error) : error;
}

export function withLlmRuntimeLifecycleErrors<P extends unknown[], R>(
  complete: (...params: P) => Promise<R>,
): (...params: P) => Promise<R> {
  return (...params) =>
    complete(...params).catch((error: unknown) => {
      throw mapLlmPreparationError(error);
    });
}
