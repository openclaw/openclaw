import { PreparedModelRuntimePublicationSupersededError } from "../../prepared-model-runtime.errors.js";
import {
  acquireAgentRunPreparedModelRuntime,
  acquireReadOnlyPreparedModelRuntime,
} from "../../prepared-model-runtime.js";
import { getPreparedPluginGenerationConfiguredBase } from "../../prepared-model-runtime.plugin-generation.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimePluginGeneration,
} from "../../prepared-model-runtime.types.js";

export async function admitEmbeddedRunRuntime(
  input: PreparedModelRuntimeInput,
  options: {
    isolatedReadOnly: boolean;
    retainIdleRunOwner: boolean;
    refreshed: boolean;
    pluginGeneration: PreparedModelRuntimePluginGeneration | undefined;
    inheritedPluginGeneration: PreparedModelRuntimePluginGeneration | undefined;
    abortSignal: AbortSignal;
    throwIfAborted: () => void;
  },
) {
  const { abortSignal, inheritedPluginGeneration, pluginGeneration } = options;
  // Turns need only configured admission facts; inventory remains a lazy snapshot load.
  const admission = { abortSignal, catalogMode: "static" as const };
  if (options.isolatedReadOnly) {
    return acquireReadOnlyPreparedModelRuntime(input, admission);
  }
  const admit = (generation: PreparedModelRuntimePluginGeneration | undefined) =>
    acquireAgentRunPreparedModelRuntime(input, {
      ...admission,
      retainIdleRunOwner: options.retainIdleRunOwner,
      ...(options.refreshed ? { waitForReplacementPublication: true } : {}),
      ...(generation ? { pluginGeneration: generation } : {}),
    });
  try {
    return await admit(pluginGeneration);
  } catch (error) {
    // Only an inherited derived view can retry. An explicit caller pin remains authoritative.
    const configuredGeneration =
      error instanceof PreparedModelRuntimePublicationSupersededError &&
      inheritedPluginGeneration &&
      pluginGeneration === inheritedPluginGeneration
        ? getPreparedPluginGenerationConfiguredBase(inheritedPluginGeneration)
        : undefined;
    if (!configuredGeneration || configuredGeneration === inheritedPluginGeneration) {
      throw error;
    }
    options.throwIfAborted();
    return admit(configuredGeneration);
  }
}
