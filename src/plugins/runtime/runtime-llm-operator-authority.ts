import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { admitOperatorAgent } from "../../gateway/operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { createLlmOperatorAuthorizationError } from "./runtime-llm-error.js";
import {
  captureRuntimeLlmInvocationSource,
  resolveRuntimeLlmActionTarget,
  type RuntimeLlmInvocationSource,
} from "./runtime-llm-invocation-source.js";
import type {
  LlmCompleteCaller,
  LlmCompleteParams,
  LlmCompleteResult,
} from "./runtime-llm.types.js";

type CompletionOperatorSource = {
  agentBinding?: { kind: "foreground" | "recovery"; agentId: string; sessionKey: string };
  operatorAuthority?: AdmittedRunOperatorAuthority;
  signal?: AbortSignal;
  assertCurrent: () => void;
  assertModelAllowed: (model: ModelRef | undefined) => void;
  bindModelExecution: (
    model: ModelRef | undefined,
  ) => ReturnType<typeof bindOperatorModelExecution>;
};

function withOperatorAuthorization<T>(check: () => T): T {
  try {
    return check();
  } catch (cause) {
    throw createLlmOperatorAuthorizationError(cause);
  }
}

export function bindLlmOperatorAuthority(
  hostCaller: LlmCompleteCaller | undefined,
  complete: (
    params: LlmCompleteParams,
    source: CompletionOperatorSource,
  ) => Promise<LlmCompleteResult>,
): (params: LlmCompleteParams, source?: RuntimeLlmInvocationSource) => Promise<LlmCompleteResult> {
  return (input, capturedSource) => {
    const params = { ...input };
    return runWithAsyncWorkResources(async (onAcquired) => {
      if (hostCaller?.kind === "context-engine") {
        if (params.execution?.webSearch) {
          throw createLlmOperatorAuthorizationError(
            new Error("Native search requires a conversation tool caller."),
          );
        }
        return await complete(params, {
          signal: params.signal,
          assertCurrent: () => {},
          assertModelAllowed: () => {},
          bindModelExecution: () => undefined,
        });
      }
      const { borrowed, caller, action } =
        capturedSource ?? captureRuntimeLlmInvocationSource(hostCaller?.id);
      const selected = resolveRuntimeLlmActionTarget(action, params.agentId);
      const target = borrowed?.target ?? caller ?? selected;
      const agentBinding = target
        ? {
            kind: borrowed ? ("recovery" as const) : ("foreground" as const),
            agentId: target.agentId,
            sessionKey: target.sessionKey,
          }
        : undefined;
      withOperatorAuthorization(() => {
        if (action && !action.active) {
          throw new Error(
            "Plugin LLM completion cannot use a settled session action. Start the completion before the session-action handler returns.",
          );
        }
        borrowed?.assertCurrent();
        if (params.execution?.webSearch) {
          const assertToolAllowed = borrowed?.assertToolAllowed ?? caller?.assertToolAllowed;
          if (!assertToolAllowed) {
            throw new Error("Native search requires the conversation tool policy.");
          }
          assertToolAllowed("web_search");
        }
        if (
          borrowed &&
          caller &&
          (caller.agentId !== borrowed.target.agentId ||
            caller.sessionKey !== borrowed.target.sessionKey)
        ) {
          throw new Error("Plugin LLM completion has conflicting invocation targets.");
        }
      });
      const capturedOperator = await Promise.resolve(
        action?.operator ??
          action?.captureOperator() ??
          captureAmbientGatewayOperatorAuthority({
            missingBindingError: () =>
              new Error("Plugin model completion requires its current Gateway binding."),
            retainInherited: true,
          }),
      ).catch((cause: unknown) => {
        throw createLlmOperatorAuthorizationError(cause);
      });
      const resources = new AsyncDisposableStack();
      if (capturedOperator?.release) {
        resources.defer(capturedOperator.release);
      }
      onAcquired({ release: () => resources.disposeAsync() });
      const operatorAuthority = capturedOperator?.authority;
      if (selected) {
        withOperatorAuthorization(() => admitOperatorAgent(operatorAuthority, selected.agentId));
      }
      const signals = [params.signal, operatorAuthority?.signal, borrowed?.signal].filter(
        (signal): signal is AbortSignal => signal !== undefined,
      );
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      const assertCurrent = () => {
        withOperatorAuthorization(() => {
          borrowed?.assertCurrent();
          capturedOperator.assertInvocationCurrent?.();
        });
      };
      assertCurrent();
      return await complete(params, {
        agentBinding,
        operatorAuthority,
        signal,
        assertCurrent,
        assertModelAllowed: (model) =>
          withOperatorAuthorization(() => assertOperatorModelAllowed(operatorAuthority, model)),
        bindModelExecution: (model) => {
          const execution = bindOperatorModelExecution(
            operatorAuthority,
            model,
            createLlmOperatorAuthorizationError,
          );
          if (execution) {
            resources.defer(execution.release);
          }
          return execution;
        },
      });
    });
  };
}
