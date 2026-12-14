import { AsyncLocalStorage } from "node:async_hooks";
import type { CapturedGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import { createLlmOperatorAuthorizationError } from "./runtime-llm-error.js";

export type SessionActionModelTarget = Readonly<{
  pluginId: string;
  agentId: string;
  sessionKey: string;
  captureOperator: () => Promise<CapturedGatewayOperatorAuthority>;
}>;

export type CapturedSessionActionModelTarget = SessionActionModelTarget & {
  operator: CapturedGatewayOperatorAuthority;
};

const targets = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionActionModelTarget"),
  () => new AsyncLocalStorage<(SessionActionModelTarget & { active: boolean }) | undefined>(),
);

export async function withSessionActionModelTarget<T>(
  target: SessionActionModelTarget | undefined,
  run: () => T,
): Promise<T> {
  if (!target && !targets.getStore()) {
    return run();
  }
  const selected = target && { ...target, active: true };
  try {
    const result = runWithAsyncStore(targets, selected, run);
    return result instanceof Promise ? await result : result;
  } finally {
    if (selected) {
      selected.active = false;
    }
  }
}

export function captureSessionActionModelTarget(
  agentId: string | undefined,
  pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId,
): SessionActionModelTarget | undefined {
  const target = targets.getStore();
  if (target && !target.active) {
    throw createLlmOperatorAuthorizationError(new Error("Plugin session action has ended."));
  }
  return target?.active && target.agentId === agentId && target.pluginId === pluginId
    ? {
        pluginId: target.pluginId,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        captureOperator: target.captureOperator,
      }
    : undefined;
}
