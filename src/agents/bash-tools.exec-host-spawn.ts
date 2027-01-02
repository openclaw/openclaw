import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { omitGatewayCredentialEnv } from "../infra/host-env-security.js";
import { prependShellPath } from "../infra/login-shell-path-carrier.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { getGatewayAgentGitHubBinDir } from "../infra/openclaw-cli-shim.js";
import { findPathKey, removePathPrepend } from "../infra/path-prepend.js";
import { carryShellScript } from "../infra/shell-script-carrier.js";
import type { SpawnInput } from "../process/supervisor/types.js";
import { readGitHubExecToken } from "./github-exec-credential.js";
import { buildDeferredShellArgv, buildGitHubExecLaunchArgv } from "./github-exec-launch.js";
import { maybeWrapCommandWithShellSnapshot } from "./shell-snapshot.js";
import { bindGatewayShell, getShellConfig } from "./shell-utils.js";
import { GatewayShellError } from "./workspace-write-scope.js";

type HostShellRequest = {
  command: string;
  workdir: string;
  env: Record<string, string>;
  shellPathBaseline?: string;
  pathPrepend?: string[];
  githubProfileDir?: string;
};

function prepareShellPath(params: HostShellRequest) {
  const env = omitGatewayCredentialEnv({ ...params.env });
  const githubBinDir = params.githubProfileDir ? getGatewayAgentGitHubBinDir() : undefined;
  const pathPrepend = githubBinDir
    ? [githubBinDir, ...(params.pathPrepend ?? [])]
    : params.pathPrepend;
  let shellPathBaseline = params.shellPathBaseline;
  if (process.platform !== "win32" && pathPrepend?.length) {
    shellPathBaseline = removePathPrepend(shellPathBaseline, pathPrepend);
    const key = findPathKey(env);
    if (env[key]) {
      env[key] = removePathPrepend(env[key], pathPrepend) ?? env[key];
    }
  }
  return { env, shellPathBaseline, pathPrepend, githubBinDir };
}

export type GatewayShellBinding = Awaited<ReturnType<typeof bindHostExecShell>>;

export type GatewayShellSelection = {
  shellBinding?: GatewayShellBinding;
  shellArgv?: readonly [string, ...string[]];
};

export async function resolveGatewayShellArgv({
  shellBinding,
  shellArgv,
}: GatewayShellSelection = {}): Promise<readonly [string, ...string[]]> {
  if (shellArgv && !shellBinding) {
    return shellArgv;
  }
  const { shell, args } = shellBinding?.config ?? (await getShellConfig());
  return [shell, ...args];
}

export async function bindHostExecShell(request: HostShellRequest & { defaultCwd?: string }) {
  const expected = prepareShellPath({
    ...request,
    pathPrepend: request.pathPrepend?.slice(),
    env: { ...request.env, OPENCLAW_SHELL: "exec" },
  });
  const binding = await bindGatewayShell(
    request.workdir,
    expected.env,
    request.defaultCwd ?? process.cwd(),
  );
  return {
    ...binding,
    async assertRequest(params: HostShellRequest, prepared: ReturnType<typeof prepareShellPath>) {
      if (
        params.command !== request.command ||
        params.workdir !== request.workdir ||
        !isDeepStrictEqual(prepared, { ...expected, env: omitGatewayCredentialEnv(expected.env) })
      ) {
        throw new GatewayShellError(
          "Gateway command or environment changed. Review the command and retry.",
        );
      }
      await binding.assertCurrent(prepared.env);
    },
  };
}

export async function prepareHostExecSpawn(
  params: HostShellRequest &
    GatewayShellSelection & {
      execCommand?: string;
      usePty: boolean;
      durable?: boolean;
      shellCheck?: string;
    },
) {
  return await runWithMainThreadTask("exec:spawn-prepare", async () => {
    const [shell, ...shellArgs] = await resolveGatewayShellArgv(params);
    const prepared = prepareShellPath(params);
    await params.shellBinding?.assertRequest(params, prepared);
    const { env, shellPathBaseline, pathPrepend, githubBinDir } = prepared;
    let commandWithPathPrepend = params.execCommand ?? params.command;
    if (process.platform !== "win32" && pathPrepend?.length) {
      commandWithPathPrepend = prependShellPath(
        commandWithPathPrepend,
        env,
        pathPrepend.join(path.delimiter),
      );
    }
    const commandWithShellSnapshot = await maybeWrapCommandWithShellSnapshot({
      enabled: params.execCommand === undefined,
      shellBinding: params.shellBinding,
      command: commandWithPathPrepend,
      shell,
      shellArgs,
      cwd: params.workdir,
      env,
      shellPathBaseline,
    });
    await params.shellBinding?.assertCurrent(env);
    const shellArgv = [shell, ...shellArgs, carryShellScript(shell, commandWithShellSnapshot, env)];
    const tokenProfileDir =
      !params.durable && !params.usePty && process.platform !== "win32"
        ? params.githubProfileDir
        : undefined;
    let expectedArgv: string[] | undefined;
    const expectedEnv = { ...env };
    return {
      mode: params.usePty ? ("pty" as const) : ("child" as const),
      get argv() {
        expectedArgv = params.githubProfileDir
          ? buildGitHubExecLaunchArgv(shellArgv, params.githubProfileDir, {
              githubHost: expectedEnv.GH_HOST,
              bashEnv: githubBinDir && path.join(githubBinDir, "bash-env"),
              tokenFromStdin: tokenProfileDir !== undefined,
              shellIdentity: params.shellBinding?.assertPinned(),
              shellCheck: params.shellCheck,
            })
          : params.shellBinding
            ? buildDeferredShellArgv(
                shellArgv,
                params.shellBinding.assertPinned(),
                params.shellCheck,
              )
            : shellArgv;
        return expectedArgv.slice();
      },
      assertLaunch: params.shellBinding
        ? (input: SpawnInput, grantEnv?: Record<string, string>) => {
            if (
              !expectedArgv ||
              !("argv" in input) ||
              !isDeepStrictEqual(input.argv, expectedArgv) ||
              input.cwd !== params.workdir ||
              !isDeepStrictEqual(
                input.env,
                grantEnv ? { ...expectedEnv, ...grantEnv } : expectedEnv,
              )
            ) {
              throw new GatewayShellError(
                "The Gateway shell invocation changed. Check the command and retry.",
              );
            }
            params.shellBinding?.assertPinned();
          }
        : undefined,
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
