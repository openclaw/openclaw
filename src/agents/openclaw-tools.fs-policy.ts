import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import {
  resolveOpenClawMediaToolsFsPolicy,
  resolveOpenClawToolsFsPolicy,
  type ToolFsPolicy,
} from "./tool-fs-policy.js";

type CapturedFsPolicyOptions = Pick<
  OpenClawToolsOptions,
  "fsPolicy" | "config" | "sessionPermissionPolicy" | "runSessionKey" | "agentSessionKey"
>;

function capturedFsPolicyParams(options: CapturedFsPolicyOptions, sessionAgentId: string) {
  return {
    cfg: options.config,
    agentId: sessionAgentId,
    sessionPermissionPolicy: options.sessionPermissionPolicy,
    attachmentReadRoot: subagentAttachmentRootForRun(
      sessionAgentId,
      options.runSessionKey ?? options.agentSessionKey,
    ),
  };
}

export function resolveCapturedOpenClawToolsFsPolicy(
  options: CapturedFsPolicyOptions,
  sessionAgentId: string,
): ToolFsPolicy | undefined {
  return (
    options.fsPolicy ??
    resolveOpenClawToolsFsPolicy(capturedFsPolicyParams(options, sessionAgentId))
  );
}

export function resolveCapturedOpenClawMediaToolsFsPolicy(
  options: CapturedFsPolicyOptions,
  sessionAgentId: string,
): ToolFsPolicy {
  return (
    options.fsPolicy ??
    resolveOpenClawMediaToolsFsPolicy(capturedFsPolicyParams(options, sessionAgentId))
  );
}
