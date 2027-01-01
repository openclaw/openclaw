import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginHookGatewayContext, PluginHookGatewayStopEvent } from "./hook-gateway.types.js";
import type { GlobalHookRunnerRegistry } from "./hook-registry.types.js";
import {
  createLiveHookRegistryFacade,
  hookRunnerGlobalState as state,
} from "./hook-runner-global-state.js";
import type { PluginHookHandlerMap, PluginHookName } from "./hook-types.js";
import { createHookRunner, type HookRunner } from "./hooks.js";

export function initializeGlobalHookRunner(registry: GlobalHookRunnerRegistry): void {
  state.registry = registry;
  ensureGlobalHookRunner();
}

export function ensureGlobalHookRunner(): HookRunner {
  if (!state.hookRunner) {
    state.hookRunner = createHookRunner(createLiveHookRegistryFacade(), {
      logger: createSubsystemLogger("plugins"),
      catchErrors: true,
      failurePolicyByHook: {
        before_agent_run: "fail-closed",
        before_install: "fail-closed",
        before_tool_call: "fail-closed",
      },
    });
  }
  return state.hookRunner;
}

export function getGlobalHookRunner(): HookRunner | null {
  return state.hookRunner;
}

export function getGlobalPluginRegistry(): GlobalHookRunnerRegistry | null {
  return state.registry;
}

export function hasActivePluginClaimOwner(pluginId: string): boolean {
  return (
    getGlobalPluginRegistry()?.typedHooks.some(
      (hook) => hook.pluginId === pluginId && hook.hookName === "inbound_claim",
    ) === true
  );
}

export function hasGlobalHooks<K extends PluginHookName>(
  hookName: K,
  ctx?: Partial<Parameters<PluginHookHandlerMap[K]>[1]>,
): boolean {
  return state.hookRunner?.hasHooks(hookName, ctx) ?? false;
}

export async function runGlobalGatewayStopSafely(params: {
  registry?: GlobalHookRunnerRegistry;
  event: PluginHookGatewayStopEvent;
  ctx: PluginHookGatewayContext;
  onError?: (err: unknown) => void;
}): Promise<void> {
  const log = createSubsystemLogger("plugins");
  const hookRunner = params.registry
    ? createHookRunner(params.registry, { logger: log })
    : getGlobalHookRunner();
  if (!hookRunner?.hasHooks("gateway_stop")) {
    return;
  }
  try {
    await hookRunner.runGatewayStop(params.event, params.ctx);
  } catch (err) {
    if (params.onError) {
      params.onError(err);
      return;
    }
    log.warn(`gateway_stop hook failed: ${String(err)}`);
  }
}

export function resetGlobalHookRunner(): void {
  state.hookRunner = null;
  state.registry = null;
}
