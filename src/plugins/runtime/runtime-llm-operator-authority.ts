import {
  assertOperatorModelAllowed,
  bindOperatorModelExecution,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { admitOperatorAgent } from "../../gateway/operator-admission.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import type { GatewaySessionModelSource } from "../../gateway/session-utils-contracts.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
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
  nativeSearch?: { config: OpenClawConfig; modelSource: GatewaySessionModelSource };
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
      let assertSearchCurrent: (() => void) | undefined;
      let searchSignal: AbortSignal | undefined;
      let nativeSearch: CompletionOperatorSource["nativeSearch"];
      const assertCurrent = () => {
        withOperatorAuthorization(() => {
          borrowed?.assertCurrent();
          capturedOperator.assertInvocationCurrent?.();
          assertSearchCurrent?.();
        });
      };
      assertCurrent();
      if (params.execution?.webSearch && target) {
        try {
          const [
            { resolveInProcessGatewayDispatch },
            { prepareGatewaySessionAccessAuthority },
            { requireSessionRowProjection },
          ] = await Promise.all([
            import("../../gateway/server-plugin-in-process-authority.js"),
            import("../../gateway/session-access-authority.js"),
            import("../../gateway/session-row-projection-access.js"),
          ]);
          assertCurrent();
          const request = {
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            name: "web_search",
          };
          const resolved = resolveInProcessGatewayDispatch("tools.invoke", request, {
            pluginRuntimeOwnerId: borrowed?.pluginId ?? hostCaller?.id,
          });
          const prepared = await prepareGatewaySessionAccessAuthority({
            policy: { mode: "write", requiredTool: "web_search" },
            requestParams: request,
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
            prepared.assertPreparationCurrent();
            if (prepared.authority.sandboxRequired) {
              throw new OperatorRefusalError("sandbox-required");
            }
            const projection = requireSessionRowProjection(resolved.context);
            const current = projection.sharingTarget({
              agentId: target.agentId,
              key: target.sessionKey,
            });
            if (!current || current.entry.sessionId !== prepared.authority.target.sessionId) {
              throw new Error("Native search conversation is unavailable.");
            }
            const retained = prepared.authority.retain();
            resources.defer(retained.release);
            searchSignal = retained.signal;
            assertSearchCurrent = () => {
              resolved.assertContextCurrent();
              retained.assertCurrent();
            };
            nativeSearch = {
              config: resolved.context.getRuntimeConfig(),
              modelSource: {
                entry: current.entry,
                readSourceEntry: (key) => {
                  const agentId = parseAgentSessionKey(key)?.agentId ?? target.agentId;
                  return projection.sharingTarget({
                    agentId,
                    key,
                    ...(agentId === current.agentId ? { storePath: current.storePath } : {}),
                  })?.entry;
                },
              },
            };
          } finally {
            prepared.authority.release();
          }
        } catch (cause) {
          throw createLlmOperatorAuthorizationError(cause);
        }
      }
      const signals = [
        params.signal,
        operatorAuthority?.signal,
        borrowed?.signal,
        searchSignal,
      ].filter((signal): signal is AbortSignal => signal !== undefined);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      assertCurrent();
      return await complete(params, {
        agentBinding,
        nativeSearch,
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
