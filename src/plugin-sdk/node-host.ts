import { resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { resolveExecutableFromUserShellPath as resolveExecutableFromUserShellPathInternal } from "../infra/shell-env.js";
import { nodeHostLauncherSearchOrder } from "../node-host/launcher-search-order.js";

export {
  decodeNodePtyResumeParams,
  decodeNodePtyStartParams,
  runNodePtyCommand,
  type NodePtyCommandResult,
  type NodePtyResumeParams,
} from "../node-host/pty-command.js";
export { validateClaudeSessionId } from "../node-host/invoke-agent-cli-claude-params.js";
export type {
  OpenClawPluginNodeHostCommandIo,
  OpenClawPluginNodeWorkspaceLease,
} from "../plugins/types.node-host.js";

/** Resolve a node-host executable using the selected PATH source policy. */
export function resolveNodeHostExecutable(
  executable: string,
  options: {
    env?: NodeJS.ProcessEnv;
    pathEnv?: string;
    includeExtensionless?: boolean;
    /** Direct lifecycle probes can bypass the request-time PATH cache. */
    useCache?: false;
    strategy: "direct" | "fallback" | "prefer";
  },
): { executable: string; pathEnv?: string } | undefined {
  const env = options.env ?? process.env;
  const resolve = (includeExtensionless: boolean) => {
    if (options.strategy === "direct") {
      const resolved = resolveExecutableFromPathEnv(
        executable,
        options.pathEnv ?? env.PATH ?? env.Path ?? "",
        env,
        { includeExtensionless, useCache: options.useCache },
      );
      return resolved ? { executable: resolved } : undefined;
    }
    return resolveExecutableFromUserShellPathInternal(executable, {
      env,
      pathEnv: options.pathEnv,
      includeExtensionless,
      strategy: options.strategy,
    });
  };
  for (const includeExtensionless of nodeHostLauncherSearchOrder(options.includeExtensionless)) {
    const resolved = resolve(includeExtensionless);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}
