import { access, constants, stat } from "node:fs/promises";
import {
  createSshSandboxSessionFromConfigText,
  runPluginCommandWithTimeout,
  shellEscape,
  type SshSandboxSession,
} from "openclaw/plugin-sdk/sandbox";
import type { ResolvedOpenShellPluginConfig } from "./config.js";

export type OpenShellExecContext = {
  config: ResolvedOpenShellPluginConfig;
  sandboxName: string;
  timeoutMs?: number;
};

export function buildOpenShellBaseArgv(config: ResolvedOpenShellPluginConfig): string[] {
  const argv = [config.command];
  if (config.gateway) {
    argv.push("--gateway", config.gateway);
  }
  if (config.gatewayEndpoint) {
    argv.push("--gateway-endpoint", config.gatewayEndpoint);
  }
  if (config.workspace) {
    argv.push("--workspace", config.workspace);
  }
  return argv;
}

function applyGatewayEndpointToSshConfig(params: {
  configText: string;
  gatewayEndpoint?: string;
}): string {
  const endpoint = params.gatewayEndpoint?.trim();
  if (!endpoint) {
    return params.configText;
  }
  return params.configText.replace(/^(\s*ProxyCommand\s+)(.*)$/m, (line, prefix, command) => {
    if (!command.includes("ssh-proxy")) {
      return line;
    }
    if (/(^|\s)--server(\s|=)|(^|\s)--gateway-endpoint(\s|=)/.test(command)) {
      return line;
    }
    return `${prefix}${command} --server ${shellEscape(endpoint)}`;
  });
}

export async function runOpenShellCli(params: {
  context: OpenShellExecContext;
  args: string[];
  signal?: AbortSignal;
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  launchErrorCode?: string;
  launchFailure?:
    | "SANDBOX_OPENSHELL_TIMEOUT"
    | "SANDBOX_OPENSHELL_WORKDIR"
    | "SANDBOX_OPENSHELL_CLI_MISSING"
    | "SANDBOX_OPENSHELL_LAUNCH";
}> {
  const result = await runPluginCommandWithTimeout({
    argv: [...buildOpenShellBaseArgv(params.context.config), ...params.args],
    cwd: params.cwd,
    signal: params.signal,
    timeoutMs: params.timeoutMs ?? params.context.timeoutMs ?? params.context.config.timeoutMs,
    env: params.env ?? process.env,
  });
  if (result.timedOut) {
    return { ...result, code: result.code || 1, launchFailure: "SANDBOX_OPENSHELL_TIMEOUT" };
  }
  if (!result.launchErrorCode) {
    return result;
  }
  if (
    params.cwd &&
    !(await Promise.all([stat(params.cwd), access(params.cwd, constants.X_OK)]).then(
      ([info]) => info.isDirectory(),
      () => false,
    ))
  ) {
    return { ...result, launchFailure: "SANDBOX_OPENSHELL_WORKDIR" };
  }
  return {
    ...result,
    launchFailure:
      result.launchErrorCode === "ENOENT"
        ? "SANDBOX_OPENSHELL_CLI_MISSING"
        : "SANDBOX_OPENSHELL_LAUNCH",
  };
}

export async function createOpenShellSshSession(params: {
  signal?: AbortSignal;
  context: OpenShellExecContext;
}): Promise<SshSandboxSession> {
  const result = await runOpenShellCli({
    context: params.context,
    args: ["sandbox", "ssh-config", params.context.sandboxName],
    signal: params.signal,
  });
  if (result.code !== 0) {
    throw Object.assign(new Error(result.stderr.trim() || "openshell sandbox ssh-config failed"), {
      code: result.launchFailure ?? "SANDBOX_SSH_CONFIG_PROVIDER",
    });
  }
  return await createSshSandboxSessionFromConfigText({
    configText: applyGatewayEndpointToSshConfig({
      configText: result.stdout,
      gatewayEndpoint: params.context.config.gatewayEndpoint,
    }),
  });
}
