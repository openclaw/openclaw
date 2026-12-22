import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { resolveEffectiveSessionReadOnly } from "./session-permission-exec-mode.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import {
  resolveOpenClawMediaToolsFsPolicy,
  resolveOpenClawToolsFsPolicy,
  type ToolFsPolicy,
} from "./tool-fs-policy.js";

type CapturedFsPolicyOptions = Pick<
  OpenClawToolsOptions,
  | "fsPolicy"
  | "config"
  | "sessionPermissionPolicy"
  | "pluginExecutionAuthority"
  | "runSessionKey"
  | "agentSessionKey"
>;

function capturedFsPolicyParams(options: CapturedFsPolicyOptions, sessionAgentId: string) {
  const participationCeiling = options.pluginExecutionAuthority?.participationCeiling;
  return {
    cfg: options.config,
    agentId: sessionAgentId,
    sessionPermissionPolicy: options.sessionPermissionPolicy,
    participationCeiling,
    attachmentReadRoot: subagentAttachmentRootForRun(
      sessionAgentId,
      options.runSessionKey ?? options.agentSessionKey,
    ),
  };
}

function applyCapturedReadOnly(
  policy: ToolFsPolicy,
  options: CapturedFsPolicyOptions,
): ToolFsPolicy {
  return resolveEffectiveSessionReadOnly({
    sessionPermissionPolicy: options.sessionPermissionPolicy,
    participationCeiling: options.pluginExecutionAuthority?.participationCeiling,
  })
    ? { ...policy, readOnly: true }
    : policy;
}

export function resolveCapturedOpenClawToolsFsPolicy(
  options: CapturedFsPolicyOptions,
  sessionAgentId: string,
): ToolFsPolicy | undefined {
  const policy =
    options.fsPolicy ??
    resolveOpenClawToolsFsPolicy(capturedFsPolicyParams(options, sessionAgentId));
  return policy ? applyCapturedReadOnly(policy, options) : undefined;
}

export function resolveCapturedOpenClawMediaToolsFsPolicy(
  options: CapturedFsPolicyOptions,
  sessionAgentId: string,
): ToolFsPolicy {
  const policy =
    options.fsPolicy ??
    resolveOpenClawMediaToolsFsPolicy(capturedFsPolicyParams(options, sessionAgentId));
  return applyCapturedReadOnly(policy, options);
}
