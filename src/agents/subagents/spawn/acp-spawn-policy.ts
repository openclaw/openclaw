import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveSandboxRuntimeStatusAsync } from "../../sandbox/runtime-status.js";
import { resolveSpawnSandboxError } from "../../spawn-plan.js";
import { resolveSenderRestrictedSpawnError } from "../../spawn-requester-policy.js";
import type { SpawnedToolContext } from "../../spawned-context.js";

export async function resolveAcpSpawnRuntimePolicyError(params: {
  cfg: OpenClawConfig;
  requesterAgentId: string;
  requesterSessionKey?: string;
  requesterSandboxed?: boolean;
  sandbox?: "inherit" | "require";
}): Promise<string | undefined> {
  const requesterRuntime = await resolveSandboxRuntimeStatusAsync({
    cfg: params.cfg,
    sessionKey: params.requesterSessionKey,
    agentId: params.requesterAgentId,
  });
  return resolveSpawnSandboxError({
    backend: "acp",
    requesterSandboxed: params.requesterSandboxed === true || requesterRuntime.sandboxed,
    sandbox: params.sandbox === "require" ? "require" : "inherit",
  });
}

export function resolveAcpSenderSpawnError(
  params: Pick<
    SpawnedToolContext,
    "inheritedToolPolicySource" | "workspaceDir" | "sessionPermissionPolicy"
  > & { requesterAgentId: string; targetAgentId: string; cwd?: string },
): string | undefined {
  const targetError = resolveSenderRestrictedSpawnError(params);
  if (targetError) {
    return targetError;
  }
  const modeRestricted =
    params.sessionPermissionPolicy !== undefined && params.sessionPermissionPolicy.mode !== "full";
  if (params.inheritedToolPolicySource !== "sender") {
    // A host-side ACP harness cannot carry this session's filesystem boundary.
    return modeRestricted
      ? `ACP agents use their own permissions and require Full access. Use runtime="subagent" for this restricted session.`
      : undefined;
  }
  const root = params.sessionPermissionPolicy?.root ?? params.workspaceDir;
  return modeRestricted ||
    !root ||
    (params.cwd && resolveUserPath(params.cwd) !== resolveUserPath(root))
    ? `ACP cannot preserve this sender's session root restrictions. Use runtime="subagent" without a cwd override.`
    : undefined;
}
