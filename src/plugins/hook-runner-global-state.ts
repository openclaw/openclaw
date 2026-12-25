// Internal state and live registry view for the global hook runner.
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GlobalHookRunnerRegistry } from "./hook-registry.types.js";
import type { PluginToolMatcher } from "./hook-types.js";
import type { HookRunner } from "./hooks.js";
import { isPluginRegistryRetired, resolveReplacedBorrowedRegistry } from "./registry-lifecycle.js";
import type {
  PluginRegistry,
  PluginTrustedToolPolicyRegistryRegistration,
} from "./registry-types.js";
import { getActivePluginRegistry } from "./runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-scope.js";
import { normalizePluginToolMatcher, pluginToolMatcherCoversTool } from "./tool-hook-matcher.js";

type TrustedPolicyHookRunnerRegistry = GlobalHookRunnerRegistry & {
  trustedToolPolicies?: PluginTrustedToolPolicyRegistryRegistration[];
};

type HookRunnerGlobalState = {
  hookRunner: HookRunner | null;
  registry: TrustedPolicyHookRunnerRegistry | null;
};

const hookRunnerGlobalStateKey = Symbol.for("openclaw.plugins.hook-runner-global-state");

// Lifecycle resets mutate this shared slot in place, including across source/built copies.
export const hookRunnerGlobalState = resolveGlobalSingleton<HookRunnerGlobalState>(
  hookRunnerGlobalStateKey,
  () => ({
    hookRunner: null,
    registry: null,
  }),
  (state) => {
    state.registry = null;
  },
  "plugin-registry",
);

function resolveRootHookRegistry(
  state: HookRunnerGlobalState,
): TrustedPolicyHookRunnerRegistry | null {
  const activeRegistry = getActivePluginRegistry();
  const initializedRegistry =
    state.registry && !isPluginRegistryRetired(state.registry as PluginRegistry)
      ? state.registry
      : null;
  if (!initializedRegistry || initializedRegistry === activeRegistry) {
    return activeRegistry ?? initializedRegistry;
  }
  // SDK consumers can initialize an isolated hook registry while a process root
  // exists. Preserve both sources, with the explicit initialization on top.
  return overlayHookRegistries(activeRegistry, initializedRegistry);
}

function overlayHookRegistries(
  baseRegistry: TrustedPolicyHookRunnerRegistry | null,
  overlayRegistry: TrustedPolicyHookRunnerRegistry | null,
): TrustedPolicyHookRunnerRegistry | null {
  if (!overlayRegistry || overlayRegistry === baseRegistry) {
    return baseRegistry;
  }
  if (!baseRegistry) {
    return overlayRegistry;
  }

  // Each higher-precedence source overlays only the contributions it carries. A
  // partial or failed source must not hide unrelated fail-closed hooks or policy.
  const overlayPluginIds = new Set(overlayRegistry.plugins.map((plugin) => plugin.id));
  const overlayLegacyHookEvents = new Map<string, Set<string>>();
  for (const hook of overlayRegistry.hooks) {
    if (!Array.isArray(hook.events)) {
      continue;
    }
    const events = overlayLegacyHookEvents.get(hook.pluginId) ?? new Set<string>();
    for (const event of hook.events) {
      events.add(event);
    }
    overlayLegacyHookEvents.set(hook.pluginId, events);
  }
  const overlayTypedHooks = new Set(
    overlayRegistry.typedHooks.map((hook) => `${hook.pluginId}\0${hook.hookName}`),
  );
  const overlayTrustedPolicies = new Set(
    (overlayRegistry.trustedToolPolicies ?? []).map(
      (entry) => `${entry.pluginId}\0${entry.policy.id}`,
    ),
  );
  const trustedToolPolicies = [
    ...(baseRegistry.trustedToolPolicies ?? []).filter(
      (entry) => !overlayTrustedPolicies.has(`${entry.pluginId}\0${entry.policy.id}`),
    ),
    ...(overlayRegistry.trustedToolPolicies ?? []),
  ].toSorted((left, right) => {
    const leftRank = left.origin === "bundled" ? 0 : 1;
    const rightRank = right.origin === "bundled" ? 0 : 1;
    return leftRank - rightRank;
  });
  return {
    hooks: [
      ...baseRegistry.hooks.flatMap((hook) => {
        const overlayEvents = overlayLegacyHookEvents.get(hook.pluginId);
        if (!overlayEvents || !Array.isArray(hook.events)) {
          return hook;
        }
        const events = hook.events.filter((event) => !overlayEvents.has(event));
        return events.length === 0 ? [] : [{ ...hook, events }];
      }),
      ...overlayRegistry.hooks,
    ],
    typedHooks: [
      ...baseRegistry.typedHooks.filter(
        (hook) => !overlayTypedHooks.has(`${hook.pluginId}\0${hook.hookName}`),
      ),
      ...overlayRegistry.typedHooks,
    ],
    plugins: [
      ...baseRegistry.plugins.filter((plugin) => !overlayPluginIds.has(plugin.id)),
      ...overlayRegistry.plugins,
    ],
    trustedToolPolicies,
  };
}

function withReplacedLoansFromGateway(registry: PluginRegistry): TrustedPolicyHookRunnerRegistry {
  const handover = resolveReplacedBorrowedRegistry(registry);
  if (!handover) {
    return registry;
  }
  const { published } = handover;
  const coversByKey = <T>(
    oldEntries: T[],
    nextEntries: T[],
    keyOf: (entry: T) => string | undefined,
    matcherOf: (entry: T) => PluginToolMatcher | undefined,
  ) =>
    [...new Set(oldEntries.map(keyOf))].every((key) => {
      const oldMatchers = oldEntries.filter((e) => keyOf(e) === key).map(matcherOf);
      const nextMatchers = nextEntries.filter((e) => keyOf(e) === key).map(matcherOf);
      const oldMatchAll = oldMatchers.filter(
        (m) => normalizePluginToolMatcher(m) === undefined,
      ).length;
      const nextMatchAll = nextMatchers.filter(
        (m) => normalizePluginToolMatcher(m) === undefined,
      ).length;
      if (oldMatchAll > nextMatchAll) {
        return false;
      }
      const tools = new Set(oldMatchers.flatMap((m) => normalizePluginToolMatcher(m) ?? []));
      return [...tools].every(
        (tool) =>
          oldMatchers.filter((m) => pluginToolMatcherCoversTool(m, tool)).length <=
          nextMatchers.filter((m) => pluginToolMatcherCoversTool(m, tool)).length,
      );
    });
  const replaced = new Set(
    [...handover.replaced].filter(
      (id) =>
        coversByKey(
          registry.typedHooks.filter((h) => h.pluginId === id && h.hookName === "before_tool_call"),
          published.typedHooks.filter(
            (h) => h.pluginId === id && h.hookName === "before_tool_call",
          ),
          (h) => h.registrationId,
          (h) => h.matcher,
        ) &&
        coversByKey(
          registry.trustedToolPolicies.filter((p) => p.pluginId === id),
          published.trustedToolPolicies.filter((p) => p.pluginId === id),
          (p) => p.policy.id,
          (p) => p.policy.matcher,
        ),
    ),
  );
  if (replaced.size === 0) {
    return registry;
  }
  const swap = <T extends { pluginId: string } | { id: string }>(own: T[], next: T[]) => {
    const idOf = (e: T) => ("pluginId" in e ? e.pluginId : e.id);
    const seen = new Set<string>();
    const out: T[] = [];
    for (const e of own) {
      const id = idOf(e);
      if (!replaced.has(id)) {
        out.push(e);
      } else if (!seen.has(id)) {
        seen.add(id);
        out.push(...next.filter((n) => idOf(n) === id));
      }
    }
    return [...out, ...next.filter((e) => replaced.has(idOf(e)) && !seen.has(idOf(e)))];
  };
  return {
    hooks: swap(registry.hooks, published.hooks),
    typedHooks: swap(registry.typedHooks, published.typedHooks),
    plugins: swap(registry.plugins, published.plugins),
    trustedToolPolicies: swap(registry.trustedToolPolicies, published.trustedToolPolicies).toSorted(
      (a, b) => Number(a.origin !== "bundled") - Number(b.origin !== "bundled"),
    ),
  };
}

function resolveHookRegistry(state: HookRunnerGlobalState): TrustedPolicyHookRunnerRegistry | null {
  const generationRegistry = getPluginRuntimeGenerationRegistry();
  if (generationRegistry && !isPluginRegistryRetired(generationRegistry)) {
    return withReplacedLoansFromGateway(generationRegistry);
  }
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? null;
  return overlayHookRegistries(
    resolveRootHookRegistry(state),
    requestRegistry && !isPluginRegistryRetired(requestRegistry)
      ? withReplacedLoansFromGateway(requestRegistry)
      : null,
  );
}

export function createLiveHookRegistryFacade(): TrustedPolicyHookRunnerRegistry {
  // The runner object stays stable while these getters select the current request
  // handle or process root on every dispatch.
  return {
    get hooks() {
      return resolveHookRegistry(hookRunnerGlobalState)?.hooks ?? [];
    },
    get typedHooks() {
      return resolveHookRegistry(hookRunnerGlobalState)?.typedHooks ?? [];
    },
    get plugins() {
      return resolveHookRegistry(hookRunnerGlobalState)?.plugins ?? [];
    },
    get trustedToolPolicies() {
      return resolveHookRegistry(hookRunnerGlobalState)?.trustedToolPolicies ?? [];
    },
  };
}

/** Get the registry view that backs global hook dispatch. */
export function getGlobalHookRunnerRegistry(): TrustedPolicyHookRunnerRegistry | null {
  return resolveHookRegistry(hookRunnerGlobalState) ? createLiveHookRegistryFacade() : null;
}
