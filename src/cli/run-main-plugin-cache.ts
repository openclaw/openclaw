import { withCliGatewayTrace } from "../gateway/cli-trace.js";
import { withUtf16DotEnvPaths } from "../infra/dotenv-global-paths.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { pluginSourceCaptureMaintenance } from "../plugins/plugin-source-capture-context.js";
import { withCliCommandCleanup, type CliHarnessCleanup } from "./runtime-cleanup-scope.js";

export async function withCliPluginInvocation<T>(
  gatewayRun: boolean,
  runCommand: (cleanup?: CliHarnessCleanup) => T | Promise<T>,
): Promise<T> {
  const run = (cleanup?: CliHarnessCleanup) => withUtf16DotEnvPaths(() => runCommand(cleanup));
  return await withCliCommandCleanup(gatewayRun, async (cleanup) => {
    if (gatewayRun) {
      return withCliGatewayTrace(true, () => run());
    }
    const cache = createPluginCache();
    cleanup?.pluginResources?.adopt({
      async release() {
        if (cache.kind === "operation") {
          const result = await retirePluginCache(cache, undefined, { waitForSettlement: true });
          if (result.failures.length > 0) {
            throw new AggregateError(
              result.failures.map((failure) => failure.error),
              "CLI plugin inventory cleanup failed",
            );
          }
        }
      },
    });
    const invoke = () =>
      withCliGatewayTrace(false, () => withPluginCache(cache, () => run(cleanup)));
    if (!cleanup?.pluginResources) {
      return invoke();
    }
    const resources = cleanup.pluginResources;
    return pluginSourceCaptureMaintenance.run(
      { scheduler: cleanup.scheduler, run: (operation) => resources.run(operation) },
      invoke,
    );
  });
}
