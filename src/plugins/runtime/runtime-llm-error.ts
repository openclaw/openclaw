import {
  getPreparedModelRuntimePluginLifecycleFailureKind,
  PreparedModelRuntimeOwnerNotPublishedError,
} from "../../agents/prepared-model-runtime-admission-errors.js";
import { AsyncWorkScopeClosedError } from "../../shared/async-work-scope.js";
import { PluginInventoryRetiredError } from "../plugin-instance-error.js";
import type { LlmCompleteErrorCode } from "./runtime-llm.types.js";

export function createLlmCompleteError(
  code: LlmCompleteErrorCode,
  message: string,
  cause?: unknown,
): Error & { code: LlmCompleteErrorCode } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    name: "LlmCompleteError",
    code,
  });
}

/** Translate only failures from the host's operator authorization checks. */
export function createLlmOperatorAuthorizationError(cause: unknown): Error {
  if (isLlmOperatorAuthorizationError(cause)) {
    return cause;
  }
  return createLlmCompleteError(
    "LLM_COMPLETION_NOT_AUTHORIZED",
    cause instanceof Error
      ? cause.message
      : "Plugin model completion operator authorization failed.",
    cause,
  );
}

export function isLlmOperatorAuthorizationError(error: unknown): error is Error {
  return (
    error instanceof Error && "code" in error && error.code === "LLM_COMPLETION_NOT_AUTHORIZED"
  );
}

/** Host reload/retirement refusals: the completion never ran and a fresh plugin operation may retry. */
export function getLlmRuntimeLifecycleFailureKind(error: unknown) {
  if (error instanceof AsyncWorkScopeClosedError) {
    return "work-scope-closed";
  }
  if (error instanceof PluginInventoryRetiredError) {
    return "plugin-inventory-retired";
  }
  return (
    getPreparedModelRuntimePluginLifecycleFailureKind(error) ??
    (error instanceof PreparedModelRuntimeOwnerNotPublishedError && error.admissionBlocked
      ? "runtime-admission-blocked"
      : undefined)
  );
}

export function isLlmRuntimeLifecycleFailure(error: unknown): error is Error {
  return getLlmRuntimeLifecycleFailureKind(error) !== undefined;
}

/** Give plugin callers a stable code for lifecycle refusals; other failures pass through. */
export function withLlmRuntimeLifecycleErrors<P, R>(
  complete: (params: P) => Promise<R>,
): (params: P) => Promise<R> {
  return (params) =>
    complete(params).catch((error: unknown) => {
      throw isLlmRuntimeLifecycleFailure(error)
        ? createLlmCompleteError("LLM_RUNTIME_LIFECYCLE", error.message, error)
        : error;
    });
}
