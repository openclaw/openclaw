import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { admitOperatorAgent } from "../../gateway/operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { resolveInProcessGatewayDispatch } from "../../gateway/server-plugin-in-process-authority.js";
import {
  prepareGatewaySessionAccessAuthority,
  type GatewaySessionAccessAuthority,
} from "../../gateway/session-access-authority.js";
import { SessionMutationAuthorizationChangedError } from "../../gateway/session-mutation-authorization-error.js";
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
  nativeWebSearch?: import("../../agents/isolated-completion-types.js").NativeWebSearchBinding;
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
        return await complete(params, {
          signal: params.signal,
          assertCurrent: () => {},
          assertModelAllowed: () => {},
          bindModelExecution: () => undefined,
        });
      }
      const { borrowed, caller, action, nativeSearch, pluginId } =
        capturedSource ?? captureRuntimeLlmInvocationSource(hostCaller?.id);
      const selected = resolveRuntimeLlmActionTarget(action, params.agentId);
      const native = params.execution?.nativeWebSearch ? nativeSearch : undefined;
      const target = borrowed?.target ?? caller ?? selected ?? native?.target;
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
        if (params.execution?.nativeWebSearch && borrowed && borrowed.pluginId !== pluginId) {
          throw new Error("Native web search requires the plugin that admitted this work.");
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
      let nativeAccess: ReturnType<GatewaySessionAccessAuthority["retain"]> | undefined;
      const assertCurrent = () => {
        withOperatorAuthorization(() => {
          borrowed?.assertCurrent();
          native?.assertCurrent();
          nativeAccess?.assertCurrent();
          capturedOperator.assertInvocationCurrent?.();
        });
      };
      assertCurrent();
      if (params.execution?.nativeWebSearch) {
        try {
          if (native) {
            await native.authorize();
          } else if (borrowed) {
            await borrowed.authorizeNativeWebSearch?.();
          } else if (caller?.nativeWebSearch) {
            const resolved = resolveInProcessGatewayDispatch("tools.invoke", caller);
            const prepared = await prepareGatewaySessionAccessAuthority({
              policy: { mode: "write", requiredTool: "web_search" },
              nativeWebSearch: caller.nativeWebSearch,
              requestParams: caller,
              client: resolved.operatorSourceClient,
              context: resolved.context,
              ownSessionOnly: false,
              hasCurrentClientAuthority: resolved.hasCurrentClientAuthority,
              assertInvocationCurrent: () => {
                assertCurrent();
                resolved.assertContextCurrent();
                resolved.assertInvocationCurrent();
              },
            });
            try {
              assertCurrent();
              nativeAccess = prepared.authority.retain();
              resources.defer(nativeAccess.release);
            } finally {
              prepared.authority.release();
            }
          }
          assertCurrent();
        } catch (error) {
          if (
            error instanceof SessionMutationAuthorizationChangedError &&
            error.error.code === "FORBIDDEN"
          ) {
            throw createLlmOperatorAuthorizationError(error);
          }
          throw error;
        }
      }
      const signals = [
        params.signal,
        operatorAuthority?.signal,
        borrowed?.signal,
        native?.signal,
        nativeAccess?.signal,
      ].filter((signal): signal is AbortSignal => signal !== undefined);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      return await complete(params, {
        agentBinding,
        nativeWebSearch: native
          ? native.binding
          : borrowed
            ? borrowed.nativeWebSearchBinding
            : caller?.nativeWebSearch,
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
