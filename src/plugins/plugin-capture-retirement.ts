import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { checkExistingDefaultBrokerResource } from "../infra/worker-native-lifecycle.js";
import type { PluginCaptureResourceInput } from "./plugin-capture-native-resource.types.js";
import { assertPluginCapturesRetiredInDirectory } from "./plugin-source-capture-directory.js";

export async function confirmPluginCapturesRetired(directory: string): Promise<void> {
  assertPluginCapturesRetiredInDirectory(directory);
  // The broker owns its own staging tokens and loaded-addon paths. Its survival
  // only matters when a retained capture overlaps the directory being removed.
  await checkExistingDefaultBrokerResource(
    resolveRuntimeProcessEntrypointUrl("pluginCaptureNativeResource"),
    { role: "check-retirement", directory } satisfies PluginCaptureResourceInput,
  );
}
