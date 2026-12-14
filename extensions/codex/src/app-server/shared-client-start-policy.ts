import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { AGENT_GIT_CONFIG_PARAMETERS } from "openclaw/plugin-sdk/process-runtime";
import { bridgeCodexAppServerStartOptions } from "./auth-bridge.js";
import type { CodexAppServerStartOptions, CodexPluginConfig } from "./config-contracts.js";
import { resolveCodexComputerUseConfig } from "./config-runtime.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";
import { withCodexAppServerGitConfig } from "./transport-stdio.js";

export async function prepareClientStartOptions(
  params: Parameters<typeof bridgeCodexAppServerStartOptions>[0],
): Promise<CodexAppServerStartOptions> {
  const startOptions = await bridgeCodexAppServerStartOptions(params);
  return startOptions.transport === "stdio" && !isCodexAppServerProxyLaunch(startOptions.args)
    ? withCodexAppServerGitConfig(startOptions, AGENT_GIT_CONFIG_PARAMETERS)
    : startOptions;
}

export const loadRuntimeArtifact = createLazyRuntimeModule(() => import("./runtime-artifact.js"));

export function shouldTrackDesktopGeneration(
  startOptions: CodexAppServerStartOptions,
  pluginConfig: CodexPluginConfig | undefined,
): boolean {
  if (startOptions.transport !== "stdio") {
    return false;
  }
  if (
    resolveCodexComputerUseConfig({ pluginConfig }).enabled &&
    (startOptions.commandSource === "managed" || startOptions.commandSource === "resolved-managed")
  ) {
    return true;
  }
  return (
    startOptions.commandSource === "managed" &&
    (startOptions.managedCommandOrder ?? "package-first") === "desktop-first"
  );
}
