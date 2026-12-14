import type { OpenClawToolsOptions } from "./openclaw-tools.types.js";
import { resolveEffectiveSessionReadOnly } from "./session-permission-exec-mode.js";
import { subagentAttachmentRootForRun } from "./subagents/subagent-attachment-paths.js";
import { resolveOpenClawToolsFsPolicy, type ToolFsPolicy } from "./tool-fs-policy.js";

/**
 * Callers that build OpenClaw tools without an fsPolicy (Gateway loopback, skill dispatch,
 * the deprecated sync factory) get the same policy the embedded runner would derive. Omission
 * must never read as "unrestricted": the delegate tool grants Full Access without it.
 */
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
