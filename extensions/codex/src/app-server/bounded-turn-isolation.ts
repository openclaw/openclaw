import { resolveCodexAppServerRuntimeOptions, type CodexPluginConfig } from "./config.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";

export type CodexBoundedTurnIsolation = "configured-transport" | "private-stdio";

type BoundedTurnOptions = {
  pluginConfig?: CodexPluginConfig;
  requireIsolatedAuth?: boolean;
};

export function resolveCodexBoundedTurnIsolation(
  options: BoundedTurnOptions,
): CodexBoundedTurnIsolation {
  return resolveCodexBoundedTurnLaunch(options).isolation;
}

export function resolveCodexBoundedTurnLaunch(options: BoundedTurnOptions) {
  const { start } = resolveCodexAppServerRuntimeOptions({ pluginConfig: options.pluginConfig });
  const isolation: CodexBoundedTurnIsolation =
    start.transport === "stdio" &&
    (start.homeScope === "agent" || options.requireIsolatedAuth === true) &&
    !isCodexAppServerProxyLaunch(start.args)
      ? "private-stdio"
      : "configured-transport";
  return { isolation, commandSource: start.commandSource };
}
