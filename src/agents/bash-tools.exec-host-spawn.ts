import path from "node:path";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getGatewayAgentGitHubBinDir } from "../infra/openclaw-cli-shim.js";
import { findPathKey, removePathPrepend } from "../infra/path-prepend.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import { readGitHubExecToken } from "./github-exec-credential.js";
import { buildGitHubExecLaunchArgv } from "./github-exec-launch.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { getShellConfig } from "./shell-utils.js";

export function execShellRuntimeEnv(env: Record<string, string>) {
  return { ...env, OPENCLAW_SHELL: "exec" };
}

export async function prepareHostExecSpawn(params: {
  command: string;
  execCommand?: string;
  shellArgv?: readonly [string, ...string[]];
  workdir: string;
  env: Record<string, string>;
  shellPathBaseline?: string;
  pathPrepend?: string[];
  githubProfileDir?: string;
  usePty: boolean;
  shellConfig?: Awaited<ReturnType<typeof getShellConfig>>;
  acceptsInput?: boolean;
}) {
  return await runWithMainThreadTask("exec:spawn-prepare", async () => {
    const { shell, args: shellArgs } = params.shellArgv
      ? { shell: params.shellArgv[0], args: params.shellArgv.slice(1) }
      : (params.shellConfig ?? (await getShellConfig()));
    const env = omitGatewayCredentialEnv(params.env);
    let shellPathBaseline = params.shellPathBaseline;
    let commandWithPathPrepend = params.execCommand ?? params.command;
    const githubBinDir = params.githubProfileDir ? getGatewayAgentGitHubBinDir() : undefined;
    const pathPrepend = githubBinDir
      ? [githubBinDir, ...(params.pathPrepend ?? [])]
      : params.pathPrepend;
    if (process.platform !== "win32" && pathPrepend && pathPrepend.length > 0) {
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
    const shellArgv = [shell, ...shellArgs, carryShellScript(shell, commandWithShellSnapshot, env)];
    const tokenProfileDir =
      params.acceptsInput && !params.usePty && process.platform !== "win32"
        ? params.githubProfileDir
        : undefined;
    return {
      mode: params.usePty ? ("pty" as const) : ("child" as const),
      argv: params.githubProfileDir
        ? buildGitHubExecLaunchArgv(shellArgv, params.githubProfileDir, {
            githubHost: env.GH_HOST,
            bashEnv: githubBinDir && path.join(githubBinDir, "bash-env"),
            tokenFromStdin: tokenProfileDir !== undefined,
          })
        : shellArgv,
      env,
      cwd: params.workdir,
      stdinMode: params.usePty ? ("pipe-open" as const) : ("pipe-closed" as const),
      ...(tokenProfileDir
        ? {
            input: async () =>
              `${await readGitHubExecToken(tokenProfileDir, env.GH_HOST).catch(() => "")}\n`,
          }
        : {}),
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
