import { AsyncLocalStorage } from "node:async_hooks";
import type { CapturedGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";

export type SessionActionModelScope = Readonly<{
  pluginId: string;
  ownerConnId?: string;
  target?: Readonly<{ agentId: string; sessionKey: string }>;
  captureOperator: (selected?: true) => Promise<CapturedSessionActionModelOperator>;
}>;

type SessionActionModelStopTarget = Readonly<{
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId?: string;
}>;

type CapturedSessionActionModelOperator = CapturedGatewayOperatorAuthority & {
  stopTarget?:
    | SessionActionModelStopTarget
    | {
        prepare: () => Promise<SessionActionModelStopTarget>;
      };
};

export type CapturedSessionActionModelScope = SessionActionModelScope &
  Readonly<{ active: boolean; operator?: CapturedGatewayOperatorAuthority }>;

const scopes = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionActionModelScope"),
  () => new AsyncLocalStorage<(SessionActionModelScope & { active: boolean }) | undefined>(),
);

export async function withSessionActionModelScope<T>(
  scope: SessionActionModelScope,
  run: () => T,
): Promise<T> {
  const action = { ...scope, active: true };
  try {
    const result = runWithAsyncStore(scopes, action, run);
    return result instanceof Promise ? await result : result;
  } finally {
    action.active = false;
  }
}

export function captureSessionActionModelScope(
  pluginId = getPluginRuntimeGatewayRequestScope()?.pluginId,
): CapturedSessionActionModelScope | undefined {
  const scope = scopes.getStore();
  return scope && scope.pluginId === pluginId ? { ...scope } : undefined;
}
