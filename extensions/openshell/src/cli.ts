import { access, constants, stat } from "node:fs/promises";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import {
  createSshSandboxSessionFromConfigText,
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
  const timeoutMs = params.timeoutMs ?? params.context.timeoutMs ?? params.context.config.timeoutMs;
  const argv = [...buildOpenShellBaseArgv(params.context.config), ...params.args];
  params.signal?.throwIfAborted();
  try {
    const { code, stdout, stderr, termination } = await runCommandWithTimeout(argv, {
      cwd: params.cwd,
      signal: params.signal,
      timeoutMs,
      env: params.env ?? process.env,
    });
    params.signal?.throwIfAborted();
    if (termination === "timeout" || termination === "no-output-timeout") {
      return {
        code: code || 1,
        stdout,
        stderr: stderr || `command timed out after ${timeoutMs}ms`,
        launchFailure: "SANDBOX_OPENSHELL_TIMEOUT",
      };
    }
    return { code: code ?? 1, stdout, stderr };
  } catch (error) {
    params.signal?.throwIfAborted();
    const result = { code: 1, stdout: "", stderr: formatErrorMessage(error) };
    if (!(error instanceof Error && "code" in error && typeof error.code === "string")) {
      return result;
    }
    const launchErrorCode = error.code;
    if (
      params.cwd &&
      !(await Promise.all([stat(params.cwd), access(params.cwd, constants.X_OK)]).then(
        ([info]) => info.isDirectory(),
        () => false,
      ))
    ) {
      return { ...result, launchErrorCode, launchFailure: "SANDBOX_OPENSHELL_WORKDIR" };
    }
    return {
      ...result,
      launchErrorCode,
      launchFailure:
        launchErrorCode === "ENOENT" ? "SANDBOX_OPENSHELL_CLI_MISSING" : "SANDBOX_OPENSHELL_LAUNCH",
    };
  }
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
