import path from "node:path";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getGatewayAgentGitHubBinDir } from "../infra/openclaw-cli-shim.js";
import { findPathKey, removePathPrepend } from "../infra/path-prepend.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import { ExecShellDriftError } from "./bash-tools.exec-launch.js";
import { buildGitHubExecLaunchArgv } from "./github-exec-launch.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { getShellConfig } from "./shell-utils.js";

export async function prepareHostExecSpawn(params: {
  command: string;
  execCommand?: string;
  enforcedShellArgv?: readonly string[];
  workdir: string;
  env: Record<string, string>;
  shellPathBaseline?: string;
  pathPrepend?: string[];
  githubProfileDir?: string;
  usePty: boolean;
}) {
  return await runWithMainThreadTask("exec:spawn-prepare", async () => {
    const { shell, args: shellArgs } = await getShellConfig();
    const env = omitGatewayCredentialEnv(params.env);
    let shellPathBaseline = params.shellPathBaseline;
    let commandWithPathPrepend = params.execCommand ?? params.command;
    const githubBinDir = params.githubProfileDir ? getGatewayAgentGitHubBinDir() : undefined;
    const pathPrepend = githubBinDir
      ? [githubBinDir, ...(params.pathPrepend ?? [])]
      : params.pathPrepend;
    if (
      !params.enforcedShellArgv &&
      process.platform !== "win32" &&
      pathPrepend &&
      pathPrepend.length > 0
    ) {
      shellPathBaseline = removePathPrepend(shellPathBaseline, pathPrepend);
      const pathKey = findPathKey(env);
      const currentPath = env[pathKey];
      if (currentPath) {
        const newPath = removePathPrepend(currentPath, pathPrepend);
        if (newPath !== undefined) {
          env[pathKey] = newPath;
        }
      }
      commandWithPathPrepend = prependShellPath(
        commandWithPathPrepend,
        env,
        pathPrepend.join(path.delimiter),
      );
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
    const shellArgv = [shell, ...shellArgs, commandWithShellSnapshot];
    const expected = params.enforcedShellArgv;
    if (
      expected &&
      (shellArgv.length !== expected.length ||
        shellArgv.some((arg, index) => arg !== expected[index]) ||
        (githubBinDir && env[findPathKey(env)]?.split(path.delimiter, 1)[0] !== githubBinDir))
    ) {
      throw new ExecShellDriftError("shell");
    }
    shellArgv[shellArgv.length - 1] = carryShellScript(shell, commandWithShellSnapshot, env);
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
