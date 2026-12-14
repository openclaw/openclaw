import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { admitOperatorAgent } from "../../gateway/operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { readPluginSessionWorkAuthority } from "../../gateway/plugin-session-work-authority.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { runWithAsyncWorkResources } from "../../shared/async-work-resources.js";
import { createLlmOperatorAuthorizationError } from "./runtime-llm-error.js";
import type {
  LlmCompleteCaller,
  LlmCompleteParams,
  LlmCompleteResult,
} from "./runtime-llm.types.js";
import {
  captureSessionActionModelScope,
  type CapturedSessionActionModelScope,
} from "./session-action-model-scope.js";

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
): (
  params: LlmCompleteParams,
  target?: CapturedSessionActionModelScope,
) => Promise<LlmCompleteResult> {
  return (input, capturedTarget) => {
    const params = { ...input };
    return runWithAsyncWorkResources(async (onAcquired) => {
      if (hostCaller?.kind === "context-engine") {
        return await complete(params, {
          signal: params.signal,
          assertCurrent: () => {},
          assertModelAllowed: () => {},
          bindModelExecution: () => undefined,
        });
      }
      const borrowed = readPluginSessionWorkAuthority();
      const caller = getGatewayToolCallerIdentity();
      const action =
        !borrowed && !caller
          ? (capturedTarget ?? captureSessionActionModelScope(hostCaller?.id))
          : undefined;
      const requestedAgentId = normalizeOptionalString(params.agentId);
      const selected =
        requestedAgentId && action?.target?.agentId === normalizeAgentId(requestedAgentId)
          ? action.target
          : undefined;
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
