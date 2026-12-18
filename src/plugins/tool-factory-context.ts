import type { PluginToolExecutionCapabilities } from "../agents/plugin-tool-execution.js";
import { assertMemoryAudienceSession } from "./memory-audience.js";
import { resolveMemoryCapabilityRegistration } from "./memory-state.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { capturePluginLifecycleAuthority } from "./registry-lifecycle.js";
import type { PluginRegistry, PluginToolRegistration } from "./registry-types.js";
import type { OpenClawPluginToolContext } from "./tool-types.js";

export function createPluginToolFactoryContext(params: {
  entry: PluginToolRegistration;
  registry: PluginRegistry;
  context: OpenClawPluginToolContext;
  assertInvocationCurrent?: () => void;
  bindExecutionCapabilities?: (
    assertCurrent: () => void,
    signal: AbortSignal | undefined,
    entry: PluginToolRegistration,
  ) => PluginToolExecutionCapabilities;
}): OpenClawPluginToolContext {
  const { entry, registry, context } = params;
  if (context.memoryAudience) {
    assertMemoryAudienceSession(context.memoryAudience, context.sessionKey);
  }
  const record = registry.plugins.find((candidate) => candidate.id === entry.pluginId);
  const authority = capturePluginLifecycleAuthority(registry, record, { scopedRuntime: true });
  const assertMemoryAudienceCurrent =
    resolveMemoryCapabilityRegistration(registry.memoryCapabilities)?.pluginId === entry.pluginId
      ? context.assertMemoryAudienceCurrent
      : undefined;
  const assertInvocationCurrent = () => {
    if (!authority?.()) {
      throw new Error(`Plugin "${entry.pluginId}" tool runtime is no longer active.`);
    }
    if (entry.contextVersion === 2 && !params.assertInvocationCurrent) {
      throw new Error(
        "Plugin tool invocation authority is unavailable outside an admitted run or request",
      );
    }
    params.assertInvocationCurrent?.();
    assertMemoryAudienceCurrent?.();
  };
  const readVerifiedDiscordSource = context.readVerifiedDiscordSource;
  return {
    ...context,
    ...(readVerifiedDiscordSource
      ? {
          readVerifiedDiscordSource: () => {
            const source = readVerifiedDiscordSource();
            if (!source) {
              return undefined;
            }
            try {
              assertInvocationCurrent();
            } catch {
              return undefined;
            }
            return source;
          },
        }
      : {}),
    ...(entry.contextVersion === 2
      ? params.bindExecutionCapabilities?.(
          assertInvocationCurrent,
          record && getPluginInstance(record)?.lifecycle.signal,
          entry,
        )
      : {}),
    assertInvocationCurrent:
      entry.contextVersion === 2 || params.assertInvocationCurrent
        ? assertInvocationCurrent
        : undefined,
  };
}
