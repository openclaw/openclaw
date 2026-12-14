import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../../gateway/server-methods/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { withAgentDatabasePreparationContext } from "../../state/agent-database-preparation-context.js";
import {
  getPluginExecutionFrame,
  runWithPluginExecutionFrame,
} from "../plugin-instance-invocation.js";
import type { PluginInstanceInvocation } from "../plugin-instance-invocation.types.js";
import type { PluginOrigin } from "../plugin-origin.types.js";
import { mapPluginReturnPromise, resolvePluginReturnPromise } from "../plugin-return-value.js";
import type { DeclaredProviderOwnerIndex } from "../provider-owner-index.js";
import type { PluginRegistry } from "../registry-types.js";
import { getPluginRegistryState } from "../runtime-state.js";
import { getPluginRuntimeExecutionFrame, PluginRuntimeExecutionFrame } from "./execution-frame.js";
import type {
  PluginRuntimeGatewayRequestScope,
  SessionActionModelTarget,
} from "./gateway-request-scope.types.js";
import { getPluginRuntimeLoadContextState } from "./load-context-state.js";

export {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  getGatewayContextResolver,
  getSharedGatewayContextResolver,
  hasGatewayContextOwner,
} from "./gateway-context-binding.js";

type PluginRuntimePluginScope = {
  pluginId: string;
  pluginSource?: string;
  pluginOrigin?: PluginOrigin;
  pluginTrustedOfficialInstall?: boolean;
};

function runWithPluginGatewayScope<T>(
  gatewayScope: PluginRuntimeGatewayRequestScope,
  run: () => T,
  invocation?: PluginInstanceInvocation,
): T {
  const current = getPluginExecutionFrame();
  const call = invocation ?? current?.invocation;
  const runtime = getPluginRuntimeExecutionFrame(current);
  if (runtime?.gatewayScope === gatewayScope && runtime.invocation === call) {
    return run();
  }
  return runWithPluginExecutionFrame(
    new PluginRuntimeExecutionFrame(current ?? {}, gatewayScope, runtime?.generationRegistry, call),
    run,
  );
}

const isNotWebchatConnect = () => false;

function settleRegistryScope(completion: Promise<unknown>, held: PluginRegistry[]) {
  return mapPluginReturnPromise(
    completion,
    (value) => {
      held.length = 0;
      return value;
    },
    (error) => {
      held.length = 0;
      throw error;
    },
  ).value;
}

export const ExpiredPluginRegistryScopeError = resolveGlobalSingleton(
  Symbol.for("openclaw.expiredPluginRegistryScopeError"),
  () =>
    class extends Error {
      constructor() {
        super("Plugin registry scope is no longer available");
      }
    },
);

const borrowedRegistryProperty: PropertyDescriptor = { enumerable: true, configurable: true };

function bindBorrowedRegistry(
  scope: PluginRuntimeGatewayRequestScope,
  registry: PluginRegistry | undefined,
  initiallyExpired = false,
): void {
  let expired = initiallyExpired;
  let reference = registry && new WeakRef(registry);
  borrowedRegistryProperty.get = () => {
    const current = reference?.deref();
    if (expired || (reference && !current)) {
      throw new ExpiredPluginRegistryScopeError();
    }
    return current;
  };
  borrowedRegistryProperty.set = (next: PluginRegistry | undefined) => {
    reference = next && new WeakRef(next);
    expired = false;
  };
  Object.defineProperty(scope, "pluginRegistry", borrowedRegistryProperty);
}

function copyGatewayScope(
  current: PluginRuntimeGatewayRequestScope | undefined,
  inheritRegistry = true,
): PluginRuntimeGatewayRequestScope {
  const scoped: PluginRuntimeGatewayRequestScope = { isWebchatConnect: isNotWebchatConnect };
  if (!current) {
    return scoped;
  }
  for (const key of Object.keys(current)) {
    if (key !== "pluginRegistry") {
      Reflect.set(scoped, key, Reflect.get(current, key));
    }
  }
  for (const key of Object.getOwnPropertySymbols(current)) {
    if (Object.prototype.propertyIsEnumerable.call(current, key)) {
      Reflect.set(scoped, key, Reflect.get(current, key));
    }
  }
  if (inheritRegistry && Object.prototype.propertyIsEnumerable.call(current, "pluginRegistry")) {
    try {
      bindBorrowedRegistry(scoped, current.pluginRegistry);
    } catch (error) {
      if (!(error instanceof ExpiredPluginRegistryScopeError)) {
        throw error;
      }
      bindBorrowedRegistry(scoped, undefined, true);
    }
  }
  return scoped;
}

export function getPluginRuntimeGatewayNodeAuthorities() {
  const scope = getPluginRuntimeGatewayRequestScope();
  return {
    invokeWithSessionNodeAuthority: scope?.invokeWithSessionNodeAuthority,
    nodePlacementGrantAuthority: scope?.nodePlacementGrantAuthority,
  };
}

export function withPluginRuntimeGatewayRequestScope<T>(
  scope: PluginRuntimeGatewayRequestScope,
  run: () => T,
): T {
  return runWithPluginGatewayScope(scope, run);
}

export function withPluginRuntimeGatewayContextResolver<T>(
  resolveGatewayContext: GatewayContextResolver | undefined,
  run: () => T,
  options?: { inheritRequestScope?: boolean },
): T {
  const current =
    options?.inheritRequestScope === false ? undefined : getPluginRuntimeGatewayRequestScope();
  const scoped = copyGatewayScope(current);
  scoped.isWebchatConnect = current?.isWebchatConnect ?? isNotWebchatConnect;
  scoped.resolveGatewayContext = resolveGatewayContext;
  delete scoped.context;
  return withAgentDatabasePreparationContext(
    resolveAgentDatabasePreparation(resolveGatewayContext),
    () => runWithPluginGatewayScope(scoped, run),
  );
}

const resolveUnboundAgentDatabasePreparation = () => undefined;
const agentDatabasePreparationResolvers = new WeakMap<
  GatewayContextResolver,
  () => GatewayRequestContext["agentDatabaseStartup"]
>();

function resolveAgentDatabasePreparation(
  resolveGatewayContext: GatewayContextResolver | undefined,
) {
  if (!resolveGatewayContext) {
    return resolveUnboundAgentDatabasePreparation;
  }
  let resolve = agentDatabasePreparationResolvers.get(resolveGatewayContext);
  if (!resolve) {
    resolve = () => resolveGatewayContext()?.agentDatabaseStartup;
    agentDatabasePreparationResolvers.set(resolveGatewayContext, resolve);
  }
  return resolve;
}

export function withPluginRuntimeRegistryScope<T>(
  registry: PluginRegistry | undefined,
  run: () => T,
  declaredProviderOwners?: DeclaredProviderOwnerIndex,
): T {
  if (!registry) {
    return run();
  }
  const current = getPluginRuntimeGatewayRequestScope();
  return runWithPluginGatewayScope(
    createRegistryScope(registry, current, declaredProviderOwners),
    () => {
      const value = run();
      const completion = resolvePluginReturnPromise(value);
      // SAFETY: Awaiting the callback preserves its value and rejection reason.
      return completion ? (settleRegistryScope(completion, [registry]) as T) : value;
    },
  );
}

export function createRegistryScope(
  registry: PluginRegistry,
  current: PluginRuntimeGatewayRequestScope | undefined,
  declaredProviderOwners?: DeclaredProviderOwnerIndex,
): PluginRuntimeGatewayRequestScope {
  const scoped = copyGatewayScope(current, false);
  let inheritedOwners: DeclaredProviderOwnerIndex | undefined;
  if (declaredProviderOwners === undefined && current) {
    try {
      if (current.pluginRegistry === registry) {
        inheritedOwners = current.declaredProviderOwners;
      }
    } catch (error) {
      if (!(error instanceof ExpiredPluginRegistryScopeError)) {
        throw error;
      }
    }
  }
  bindBorrowedRegistry(scoped, registry);
  scoped.declaredProviderOwners =
    declaredProviderOwners ??
    inheritedOwners ??
    getPluginRuntimeLoadContextState(registry)?.declaredProviderOwners;
  return scoped;
}

function applyPluginScope(
  scoped: PluginRuntimeGatewayRequestScope,
  scope: PluginRuntimePluginScope,
): void {
  scoped.pluginId = scope.pluginId;
  if (scope.pluginSource !== undefined) {
    scoped.pluginSource = scope.pluginSource;
  } else {
    delete scoped.pluginSource;
  }
  if (scope.pluginOrigin !== undefined) {
    scoped.pluginOrigin = scope.pluginOrigin;
  } else {
    delete scoped.pluginOrigin;
  }
  if (scope.pluginTrustedOfficialInstall !== undefined) {
    scoped.pluginTrustedOfficialInstall = scope.pluginTrustedOfficialInstall;
  } else {
    delete scoped.pluginTrustedOfficialInstall;
  }
}

export function withPluginRuntimePluginScope<T>(
  scope: PluginRuntimePluginScope,
  run: () => T,
  registry?: PluginRegistry,
  invocation?: PluginInstanceInvocation,
): T {
  const current = getPluginRuntimeGatewayRequestScope();
  const scoped: PluginRuntimeGatewayRequestScope = registry
    ? createRegistryScope(registry, current)
    : copyGatewayScope(current);
  applyPluginScope(scoped, scope);
  return runWithPluginGatewayScope(scoped, run, invocation);
}

export function runOutsidePluginRuntimeRegistryScope<T>(run: () => T): T {
  const current = getPluginRuntimeGatewayRequestScope();
  if (!current) {
    return run();
  }
  const scoped = copyGatewayScope(current, false);
  scoped.pluginRegistry = undefined;
  scoped.declaredProviderOwners = undefined;
  return runWithPluginGatewayScope(scoped, run);
}

export async function withSessionActionModelTarget<T>(
  target: SessionActionModelTarget | undefined,
  run: () => T,
): Promise<T> {
  const current = getPluginRuntimeGatewayRequestScope();
  if (!target && !current?.sessionActionModelTarget) {
    return run();
  }
  const scope = copyGatewayScope(current);
  const selected = target && { ...target, active: true };
  scope.sessionActionModelTarget = selected;
  try {
    const result = runWithPluginGatewayScope(scope, run);
    return result instanceof Promise ? await result : result;
  } finally {
    if (selected) {
      selected.active = false;
    }
  }
}

export function captureSessionActionModelTarget(
  agentId: string | undefined,
  pluginId?: string,
): SessionActionModelTarget | undefined {
  const scope = getPluginRuntimeGatewayRequestScope();
  const target = scope?.sessionActionModelTarget;
  return target?.active &&
    target.agentId === agentId &&
    target.pluginId === (pluginId ?? scope?.pluginId)
    ? {
        pluginId: target.pluginId,
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        assertCurrent: target.assertCurrent,
      }
    : undefined;
}

export function getPluginRuntimeGatewayRequestScope():
  | PluginRuntimeGatewayRequestScope
  | undefined {
  return getPluginRuntimeExecutionFrame()?.gatewayScope;
}

export function getPluginRegistryForContext(): PluginRegistry | null {
  const state = getPluginRegistryState();
  return (
    state?.registrationContext?.registry ??
    getPluginRuntimeGatewayRequestScope()?.pluginRegistry ??
    state?.activeRegistry ??
    null
  );
}

export function getInProcessGatewayRequestContext(
  resolveGatewayContext?: GatewayContextResolver,
): GatewayRequestContext | undefined {
  if (resolveGatewayContext) {
    return resolveGatewayContext();
  }
  const scope = getPluginRuntimeGatewayRequestScope();
  return scope?.resolveGatewayContext ? scope.resolveGatewayContext() : scope?.context;
}
