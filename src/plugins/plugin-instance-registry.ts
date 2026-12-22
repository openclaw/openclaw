import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import type {
  PluginInstanceOwner,
  PluginInstanceCall,
  PluginInstanceConsumerState,
} from "./plugin-instance-scope.js";
import { isPluginRegistryRetired } from "./registry-lifecycle.js";
import type { PluginRegistry } from "./registry-types.js";
import { withPluginRuntimePluginScope } from "./runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";

/** Only fresh work follows adoption out of a retired generation. */
export function enterPluginRegistry<T>(
  owner: PluginInstanceOwner,
  lease: PluginInstanceCall | undefined,
  consumer: PluginInstanceConsumerState | undefined,
  fresh: boolean,
  held: { registry?: PluginRegistry } | undefined,
  runtimeScope: Parameters<typeof withPluginRuntimePluginScope>[0],
  run: () => T,
  call: Parameters<typeof withPluginRuntimePluginScope>[3],
): T {
  const { record } = owner;
  const generation = getPluginRuntimeGenerationRegistry();
  const prepared =
    lease?.registry ?? (generation?.plugins.includes(record) ? generation : undefined);
  const redirected = fresh && prepared !== undefined && isPluginRegistryRetired(prepared);
  const registry = consumer?.registry ?? (prepared && !redirected ? prepared : owner.registry);
  if (!registry) {
    throw new PluginInstanceUnavailableError(record.id);
  }
  if (redirected && lease) {
    lease.registry = registry;
  }
  if (held) {
    held.registry = registry;
  }
  if (generation && fresh && isPluginRegistryRetired(generation)) {
    return runOutsidePluginRuntimeGenerationScope(() =>
      withPluginRuntimePluginScope(runtimeScope, run, registry, call),
    );
  }
  return withPluginRuntimePluginScope(runtimeScope, run, registry, call);
}
