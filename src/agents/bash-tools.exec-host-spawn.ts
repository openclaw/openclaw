import path from "node:path";
import { isPosixScriptShell } from "../infra/exec-command-resolution.js";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getGatewayAgentGitHubBinDir } from "../infra/openclaw-cli-shim.js";
import { findPathKey, removePathPrepend } from "../infra/path-prepend.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import { readGitHubExecToken } from "./github-exec-credential.js";
import { buildGitHubExecLaunchArgv } from "./github-exec-launch.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { getShellConfig, type ShellConfig } from "./shell-utils.js";

type HostShellEnvironment = {
  env: Record<string, string>;
  pathPrepend?: string[];
  githubProfileDir?: string;
};

export function prepareHostShellEnvironment(params: HostShellEnvironment) {
  const githubBinDir = params.githubProfileDir ? getGatewayAgentGitHubBinDir() : undefined;
  const pathPrepend = githubBinDir
    ? [githubBinDir, ...(params.pathPrepend ?? [])]
    : params.pathPrepend;
  const env = omitGatewayCredentialEnv(params.env);
  if (process.platform !== "win32" && pathPrepend?.length) {
    const key = findPathKey(env);
    const shellPath = removePathPrepend(env[key], pathPrepend);
    if (shellPath !== undefined) {
      return { env: { ...env, [key]: shellPath }, githubBinDir, pathPrepend };
    }
  }
  return { env, githubBinDir, pathPrepend };
}

export async function prepareHostExecSpawn(
  params: HostShellEnvironment & {
    command: string;
    execCommand?: string;
    shellArgv?: readonly [string, ...string[]];
    reviewedShell?: ShellConfig;
    workdir: string;
    shellPathBaseline?: string;
    usePty: boolean;
    durable?: boolean;
  },
) {
  return await runWithMainThreadTask("exec:spawn-prepare", async () => {
    const { shell, args: shellArgs } =
      params.reviewedShell ??
      (params.shellArgv
        ? { shell: params.shellArgv[0], args: params.shellArgv.slice(1) }
        : await getShellConfig());
    const { env, githubBinDir, pathPrepend } = prepareHostShellEnvironment(params);
    let shellPathBaseline = params.shellPathBaseline;
    let commandWithPathPrepend = params.execCommand ?? params.command;
    if (process.platform !== "win32" && pathPrepend?.length) {
      shellPathBaseline = removePathPrepend(shellPathBaseline, pathPrepend);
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
    const argv0 = params.reviewedShell?.argv0;
    if (
      argv0 &&
      (params.usePty || params.githubProfileDir || params.durable) &&
      shellArgs.at(-1) === "-c" &&
      argv0 !== "fish" &&
      isPosixScriptShell(argv0)
    ) {
      shellArgv.push(argv0);
    }
    const tokenProfileDir =
      params.durable === false && !params.usePty && process.platform !== "win32"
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
