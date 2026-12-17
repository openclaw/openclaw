import { normalizeProviderFailoverReason } from "../agents/failover/signal.js";
import {
  resolveLoadedProviderRuntimePlugin,
  resolveLoadedProviderPluginsForHooks,
} from "./provider-hook-runtime.js";
import type { ProviderFailoverErrorContext, ProviderPlugin } from "./types.js";

export function classifyProviderFailoverSignalWithPlugin(params: {
  provider?: string;
  workspaceDir?: string;
  context: ProviderFailoverErrorContext;
}) {
  const plugins = resolveProviderPluginsForScopedHook(params);
  for (const plugin of plugins) {
    if (params.context.responseErrorCode !== undefined) {
      return plugin.matchesPrimaryResponseContextOverflow?.(params.context.responseErrorCode) ===
        true
        ? "context_overflow"
        : undefined;
    }
    if (plugin.matchesContextOverflowError?.(params.context)) {
      return "context_overflow";
    }
    const reason: unknown = plugin.classifyFailoverReason?.(params.context);
    if (reason) {
      return normalizeProviderFailoverReason(reason);
    }
  }
  return undefined;
}

function resolveProviderPluginsForScopedHook(
  params: Parameters<typeof classifyProviderFailoverSignalWithPlugin>[0],
): ProviderPlugin[] {
  if (!params.provider) {
    return params.context.responseErrorCode === undefined
      ? (resolveLoadedProviderPluginsForHooks(params) ?? [])
      : [];
  }
  const plugin = resolveLoadedProviderRuntimePlugin({ ...params, provider: params.provider });
  if (plugin) {
    return [plugin];
  }
  if (hasStructuredFailoverDescriptor(params.context)) {
    return [];
  }
  return resolveLoadedProviderPluginsForHooks(params) ?? [];
}

function hasStructuredFailoverDescriptor(context: ProviderFailoverErrorContext): boolean {
  return (
    context.status !== undefined ||
    context.code !== undefined ||
    context.errorType !== undefined ||
    context.responseErrorCode !== undefined
  );
}
