import type { CodexPluginConfig } from "./config.js";
import {
  prepareCodexPluginThreadConfigStartupProvider,
  resolveCodexPluginThreadConfigStartupPolicy,
} from "./plugin-thread-config-deadline.js";

export function preparePluginThreadConfigForTest(
  pluginConfig: CodexPluginConfig,
  appCacheKey: string,
  scheduledRuntimeAuthority?: Parameters<
    typeof resolveCodexPluginThreadConfigStartupPolicy
  >[0]["scheduledRuntimeAuthority"],
) {
  return prepareCodexPluginThreadConfigStartupProvider({
    startupPolicy: resolveCodexPluginThreadConfigStartupPolicy({
      pluginConfig,
      nativeToolSurfaceEnabled: true,
      scheduledRuntimeAuthority,
    }),
    appCacheKey,
    scheduledRuntimeAuthority,
  });
}
