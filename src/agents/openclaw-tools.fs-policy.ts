import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { resolveEffectiveSessionReadOnly } from "./session-permission-exec-mode.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import { resolveOpenClawToolsFsPolicy, type ToolFsPolicy } from "./tool-fs-policy.js";

export function resolveCapturedOpenClawToolsFsPolicy(
  options: Pick<
    OpenClawToolsOptions,
    | "fsPolicy"
    | "config"
    | "sessionPermissionPolicy"
    | "pluginExecutionAuthority"
    | "runSessionKey"
    | "agentSessionKey"
  >,
  sessionAgentId: string,
): ToolFsPolicy | undefined {
  const participationCeiling = options.pluginExecutionAuthority?.participationCeiling;
  const policy =
    options.fsPolicy ??
    resolveOpenClawToolsFsPolicy({
      cfg: options.config,
      agentId: sessionAgentId,
      sessionPermissionPolicy: options.sessionPermissionPolicy,
      participationCeiling,
      attachmentReadRoot: subagentAttachmentRootForRun(
        sessionAgentId,
        options.runSessionKey ?? options.agentSessionKey,
      ),
    });
  return policy &&
    resolveEffectiveSessionReadOnly({
      sessionPermissionPolicy: options.sessionPermissionPolicy,
      participationCeiling,
    })
    ? { ...policy, readOnly: true }
    : policy;
}
