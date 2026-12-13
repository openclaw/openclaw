import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { PluginHookName, PluginHookRegistration } from "./hook-types.js";
import { isPluginReloadingError } from "./plugin-replacement-retry.js";

export const HOOK_REPLACED: unique symbol = Symbol("openclaw.hookReplaced");

export class HookDispatchSelection<K extends PluginHookName> {
  private readonly replaced = new Set<string>();

  constructor(
    private readonly dispatched: readonly PluginHookRegistration<K>[],
    private readonly reselect: () => readonly PluginHookRegistration<K>[],
  ) {}

  current(hook: PluginHookRegistration<K>): PluginHookRegistration<K> | undefined {
    if (!this.replaced.has(hook.pluginId)) {
      return hook;
    }
    const position = this.dispatched
      .filter((entry) => entry.pluginId === hook.pluginId)
      .indexOf(hook);
    return this.reselect().filter((entry) => entry.pluginId === hook.pluginId)[position];
  }

  invoke<T>(
    registration: PluginHookRegistration<K>,
    run: () => T | PromiseLike<T>,
  ): Promise<T | typeof HOOK_REPLACED> {
    const replace = async (error: unknown): Promise<typeof HOOK_REPLACED> => {
      if (!isPluginReloadingError(error) || this.replaced.has(registration.pluginId)) {
        throw error;
      }
      await error.replacement;
      this.replaced.add(registration.pluginId);
      return HOOK_REPLACED;
    };
    try {
      const result = run();
      return isPromiseLike(result)
        ? Promise.resolve(result).then(undefined, replace)
        : Promise.resolve(result);
    } catch (error) {
      return replace(error);
    }
  }
}
