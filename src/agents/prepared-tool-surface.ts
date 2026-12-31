import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { isAgentToolRepeatGuardEnabled } from "./agent-scope.js";
import type { InternalCodingToolsOptions } from "./agent-tools.options.js";
import type { ApplyPatchContainmentSource } from "./apply-patch-containment-hint.js";
import { resolveImageSanitizationLimits } from "./image-sanitization.js";
import { resolveExecToolConfig } from "./lazy-exec-tool.js";
import {
  resolveEffectiveSessionReadOnly,
  resolveSessionPermissionCoreToolPolicy,
} from "./session-permission-exec-mode.js";
import { resolveToolFsConfig } from "./tool-fs-policy.js";

type CoreToolPolicyOptions = Pick<
  InternalCodingToolsOptions,
  | "config"
  | "agentId"
  | "sessionPermissionPolicy"
  | "pluginExecutionAuthority"
  | "requireWorkspaceOnly"
  | "trigger"
  | "memoryFlushWritePath"
  | "modelProvider"
  | "modelId"
  | "modelContextWindowTokens"
  | "modelHasVision"
>;

export function prepareCoreToolPolicy(
  options: CoreToolPolicyOptions,
  execConfig = resolveExecToolConfig({ cfg: options.config, agentId: options.agentId }),
) {
  const participationCeiling = options.pluginExecutionAuthority?.participationCeiling;
  const sessionPolicy = options.sessionPermissionPolicy
    ? resolveSessionPermissionCoreToolPolicy(options.sessionPermissionPolicy)
    : undefined;
  const workspaceOnly =
    participationCeiling !== undefined ||
    options.requireWorkspaceOnly === true ||
    options.trigger === "memory" ||
    (sessionPolicy?.workspaceOnly ??
      resolveToolFsConfig({ cfg: options.config, agentId: options.agentId }).workspaceOnly ===
        true);
  const readOnly = resolveEffectiveSessionReadOnly({
    sessionPermissionPolicy: options.sessionPermissionPolicy,
    participationCeiling,
  });
  const patch = execConfig.applyPatch;
  const applyPatchContainmentSource: ApplyPatchContainmentSource =
    participationCeiling || options.requireWorkspaceOnly
      ? "required-root"
      : sessionPolicy
        ? "session"
        : "config";
  return {
    workspaceOnly,
    ...(participationCeiling ? { strictWorkspaceRoot: true } : {}),
    readOnly,
    applyPatchEnabled:
      !readOnly &&
      patch?.enabled !== false &&
      isApplyPatchAllowedForModel(options, patch?.allowModels),
    applyPatchWorkspaceOnly:
      workspaceOnly || (sessionPolicy?.applyPatchWorkspaceOnly ?? patch?.workspaceOnly === true),
    applyPatchContainmentSource,
    imageSanitization: resolveImageSanitizationLimits(options.config),
    ...(options.config?.agents?.defaults?.mediaMaxMb !== undefined
      ? { mediaMaxMb: options.config.agents.defaults.mediaMaxMb }
      : {}),
    modelContextWindowTokens: options.modelContextWindowTokens,
    modelHasVision: options.modelHasVision,
    ...(isAgentToolRepeatGuardEnabled(options.config, options.agentId)
      ? {}
      : { toolRepeatGuard: false as const }),
    ...(options.trigger === "memory" && options.memoryFlushWritePath
      ? { memoryFlushWritePath: options.memoryFlushWritePath }
      : {}),
  };
}

function isApplyPatchAllowedForModel(
  options: Pick<CoreToolPolicyOptions, "modelProvider" | "modelId">,
  allowModels?: string[],
) {
  if (!Array.isArray(allowModels) || allowModels.length === 0) {
    return true;
  }
  const normalizedModelId = normalizeOptionalLowercaseString(options.modelId);
  if (!normalizedModelId) {
    return false;
  }
  const provider = normalizeOptionalLowercaseString(options.modelProvider);
  const normalizedFull =
    provider && !normalizedModelId.includes("/")
      ? `${provider}/${normalizedModelId}`
      : normalizedModelId;
  return allowModels.some((entry) => {
    const normalized = normalizeOptionalLowercaseString(entry);
    return Boolean(
      normalized && (normalized === normalizedModelId || normalized === normalizedFull),
    );
  });
}
