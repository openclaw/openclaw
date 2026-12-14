import { AsyncLocalStorage } from "node:async_hooks";
import type { CapturedGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";

export type SessionActionModelTarget = Readonly<{
  pluginId: string;
  agentId: string;
  sessionKey: string;
  captureOperator: () => Promise<CapturedGatewayOperatorAuthority>;
}>;

export type CapturedSessionActionModelTarget = SessionActionModelTarget &
  Readonly<{ active: boolean; operator?: CapturedGatewayOperatorAuthority }>;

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
  pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId,
): CapturedSessionActionModelTarget | undefined {
  const target = targets.getStore();
  return target && target.pluginId === pluginId ? { ...target } : undefined;
}
