import path from "node:path";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getGatewayAgentGitHubBinDir } from "../infra/openclaw-cli-shim.js";
import { findPathKey, removePathPrepend } from "../infra/path-prepend.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import type { GatewayShell } from "./bash-tools.exec-host-gateway.types.js";
import { ExecProcessPreflightError } from "./bash-tools.exec-launch.js";
import { buildGitHubExecLaunchArgv } from "./github-exec-launch.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { getShellConfig } from "./shell-utils.js";

export function resolveHostShellPath(params: {
  env: Record<string, string>;
  pathPrepend?: string[];
  githubProfileDir?: string;
}) {
  const githubBinDir = params.githubProfileDir ? getGatewayAgentGitHubBinDir() : undefined;
  const pathPrepend = githubBinDir
    ? [githubBinDir, ...(params.pathPrepend ?? [])]
    : params.pathPrepend;
  const pathKey = findPathKey(params.env);
  const shellPath = removePathPrepend(params.env[pathKey], pathPrepend ?? []);
  return { githubBinDir, pathPrepend, pathKey, shellPath };
}

export async function prepareHostExecSpawn(params: {
  command: string;
  execCommand?: string;
  shellConfig?: GatewayShell;
  workdir: string;
  env: Record<string, string>;
  shellPathBaseline?: string;
  pathPrepend?: string[];
  githubProfileDir?: string;
  usePty: boolean;
}) {
  return await runWithMainThreadTask("exec:spawn-prepare", async () => {
    const { shell, args: shellArgs } = params.shellConfig ?? (await getShellConfig());
    const env = omitGatewayCredentialEnv(params.env);
    let shellPathBaseline = params.shellPathBaseline;
    let commandWithPathPrepend = params.execCommand ?? params.command;
    const { githubBinDir, pathPrepend, pathKey, shellPath } = resolveHostShellPath(params);
    if (process.platform !== "win32" && pathPrepend && pathPrepend.length > 0) {
      shellPathBaseline = removePathPrepend(shellPathBaseline, pathPrepend);
      if (shellPath !== undefined) {
        env[pathKey] = shellPath;
      }
      commandWithPathPrepend = prependShellPath(
        commandWithPathPrepend,
        env,
        pathPrepend.join(path.delimiter),
      );
    }
    if (params.execCommand === undefined) {
      const denied = await params.shellConfig?.beforeSnapshot?.();
      if (denied) {
        throw new ExecProcessPreflightError(denied);
      }
    }
    const commandWithShellSnapshot = await maybeWrapCommandWithShellSnapshot({
      enabled: params.execCommand === undefined,
      command: commandWithPathPrepend,
      shell,
      shellArgs,
      cwd: params.workdir,
      env,
      shellPathBaseline,
    });
    const shellArgv = [shell, ...shellArgs, carryShellScript(shell, commandWithShellSnapshot, env)];
    return {
      mode: params.usePty ? ("pty" as const) : ("child" as const),
      argv: params.githubProfileDir
        ? buildGitHubExecLaunchArgv(shellArgv, params.githubProfileDir, {
            githubHost: env.GH_HOST,
            bashEnv: githubBinDir && path.join(githubBinDir, "bash-env"),
          })
        : shellArgv,
      env,
      cwd: params.workdir,
      stdinMode: params.usePty ? ("pipe-open" as const) : ("pipe-closed" as const),
    };
  });
}

export function resolveExecLaunchEnv(
  env: NodeJS.ProcessEnv | undefined,
  sandboxed: boolean,
  grantEnv?: Record<string, string>,
): NodeJS.ProcessEnv | undefined {
  const launchEnv = env && !sandboxed ? omitGatewayCredentialEnv(env) : env;
  return grantEnv ? { ...launchEnv, ...grantEnv } : launchEnv;
}
