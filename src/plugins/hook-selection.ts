import { isHookContextEligible } from "./hook-context-eligibility.js";
import type { HookRunnerRegistry } from "./hook-registry.types.js";
import {
  PLUGIN_HOOK_METADATA,
  type PluginHookName,
  type PluginHookRegistration,
} from "./hook-types.js";
import {
  createPluginToolMatcherScope,
  pluginToolMatcherCoversTool,
  type PluginToolMatcherScope,
} from "./tool-hook-matcher.js";
export const DEFAULT_VOID_HOOK_TIMEOUT_MS_BY_HOOK: Partial<Record<PluginHookName, number>> =
  Object.fromEntries(
    Object.entries(PLUGIN_HOOK_METADATA).map(([name, metadata]) => [name, metadata.voidTimeoutMs]),
  );
export const DEFAULT_MODIFYING_HOOK_TIMEOUT_MS_BY_HOOK: Partial<Record<PluginHookName, number>> =
  Object.fromEntries(
    Object.entries(PLUGIN_HOOK_METADATA).map(([name, metadata]) => [
      name,
      metadata.modifyingTimeoutMs,
    ]),
  );

/** Get hooks for a specific hook name, sorted by priority (higher first). */
export function getHooksForName<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  ctx?: unknown,
  toolName?: string,
): PluginHookRegistration<K>[] {
  // SAFETY: The first filter checks hookName against K before any handler is exposed to callers.
  return (registry.typedHooks as PluginHookRegistration<K>[])
    .filter((hook) => hook.hookName === hookName && isHookContextEligible(hook, ctx))
    .filter((hook) => toolName === undefined || pluginToolMatcherCoversTool(hook.matcher, toolName))
    .toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

export function getToolHookMatcherScope(
  registry: HookRunnerRegistry,
  hookName: "before_tool_call" | "after_tool_call",
): PluginToolMatcherScope | undefined {
  return createPluginToolMatcherScope(
    getHooksForName(registry, hookName).map((registration) => registration.matcher),
  );
}

export function getHooksForNameAndPlugin<K extends PluginHookName>(
  registry: HookRunnerRegistry,
  hookName: K,
  pluginId: string,
): PluginHookRegistration<K>[] {
  return getHooksForName(registry, hookName).filter((hook) => hook.pluginId === pluginId);
}
