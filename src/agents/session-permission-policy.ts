import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { resolveExecDefaultsAsync, type ExecPolicyOverrides } from "./exec-defaults.js";
import { SESSION_PERMISSION_BY_EXEC_MODE } from "./session-permission-exec-mode.js";
import { intersectSessionPermissionModes } from "./session-permission-mode.js";
import type { PreparedSessionPermissionPolicy } from "./tool-fs-policy.types.js";

export async function prepareRunSessionPermissionPolicy(params: {
  pluginExecutionAuthority?: AdmittedRunOperatorAuthority;
  root: string;
  mode?: SessionPermissionMode;
  fullAccessConsentSessionId?: string;
  config?: OpenClawConfig;
  agentId: string;
  sandboxAvailable: boolean;
  execOverrides?: ExecPolicyOverrides;
  /** Mode of the narrower session that sent this turn's request. */
  permissionCeiling?: SessionPermissionMode;
}): Promise<PreparedSessionPermissionPolicy | undefined> {
  const mode = params.permissionCeiling
    ? intersectSessionPermissionModes(params.mode ?? "full", params.permissionCeiling)
    : params.mode;
  const consent =
    mode === "full" && params.fullAccessConsentSessionId
      ? { fullAccessConsentSessionId: params.fullAccessConsentSessionId }
      : {};
  const participationCeiling = params.pluginExecutionAuthority?.participationCeiling;
  if (!participationCeiling) {
    return mode ? { root: params.root, mode, ...consent } : undefined;
  }
  const exec = await resolveExecDefaultsAsync({
    cfg: params.config,
    agentId: params.agentId,
    sessionEntry: { permissionMode: mode },
    sandboxAvailable: params.sandboxAvailable,
    execOverrides: params.execOverrides,
    participationCeiling,
  });
  return {
    root: params.root,
    mode: SESSION_PERMISSION_BY_EXEC_MODE[exec.mode],
    sourceMode: mode,
    ...(exec.mode === "full" ? consent : {}),
    execPolicy: {
      security: exec.security,
      ask: exec.ask,
      ...(exec.denyMisses ? { denyMisses: true } : {}),
    },
  };
}
