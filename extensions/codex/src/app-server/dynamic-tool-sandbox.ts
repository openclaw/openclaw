import { resolveSandboxContext } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isToolAllowed } from "openclaw/plugin-sdk/sandbox";
import { CODEX_NATIVE_TOOL_REQUIREMENTS } from "../../native-tool-policy.js";
import {
  isCodexPairedNodeRemoteExecPlacementSandbox,
  isCodexRemoteExecPlacementSandbox,
  type CodexPluginConfig,
} from "./config.js";
import type { CodexSandboxPolicy } from "./protocol.js";
export type OpenClawSandboxContext = Awaited<ReturnType<typeof resolveSandboxContext>>;
export function canCodexAppServerNativeToolSurfaceHonorSandbox(
  sandbox: OpenClawSandboxContext | undefined,
  options: { sandboxExecServerEnabled?: boolean } = {},
): boolean {
  if (!sandbox?.enabled) {
    return true;
  }
  // Codex app-server native shell, filesystem, and user MCP execution are owned
  // by the app-server process. Without the explicit exec-server integration,
  // active OpenClaw sandboxing must disable the native surface and route shell
  // access through sandbox-backed dynamic tools instead.
  return (
    options.sandboxExecServerEnabled === true &&
    (sandbox.backend || isCodexRemoteExecPlacementSandbox(sandbox)) &&
    CODEX_NATIVE_TOOL_REQUIREMENTS.every((toolName) => isToolAllowed(sandbox.tools, toolName))
  );
}
export function shouldRequireCodexSandboxExecServerEnvironment(params: {
  sandbox?: OpenClawSandboxContext;
  nativeToolSurfaceEnabled: boolean;
  sandboxExecServerEnabled: boolean;
  pluginConfig?: CodexPluginConfig;
}): boolean {
  if (
    params.pluginConfig?.appServer?.workerHostedCloud &&
    isCodexPairedNodeRemoteExecPlacementSandbox(params.sandbox)
  ) {
    return false;
  }
  return Boolean(
    isCodexRemoteExecPlacementSandbox(params.sandbox) ||
    (params.sandbox?.enabled && params.nativeToolSurfaceEnabled && params.sandboxExecServerEnabled),
  );
}
export function resolveCodexExternalSandboxPolicyForOpenClawSandbox(
  sandbox: OpenClawSandboxContext | undefined,
): CodexSandboxPolicy | undefined {
  if (sandbox?.backendId === "node" && isCodexPairedNodeRemoteExecPlacementSandbox(sandbox)) {
    return undefined;
  }
  const backendId = sandbox?.backendId.trim().toLowerCase();
  const dockerNetwork = backendId === "docker" || backendId === "podman";
  const network = dockerNetwork ? sandbox?.docker?.network?.trim().toLowerCase() : undefined;
  return {
    type: "externalSandbox",
    networkAccess: !dockerNetwork || (network && network !== "none") ? "enabled" : "restricted",
  };
}
