import type { PluginApprovalRequest } from "openclaw/plugin-sdk/approval-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

export function resolvePluginApprovalSlackApprovers(
  cfg: OpenClawConfig,
  request: PluginApprovalRequest,
): readonly string[] | undefined {
  const policy = cfg.approvals?.plugin?.slack;
  if (!policy) {
    return undefined;
  }
  const subject = request.request.policySubject;
  const plugins = policy.plugins;
  if (!subject && plugins && Object.keys(plugins).length > 0) {
    return [];
  }
  const plugin =
    subject && plugins && Object.hasOwn(plugins, subject.pluginKey)
      ? plugins[subject.pluginKey]
      : undefined;
  const tools = plugin?.tools;
  if (tools && Object.keys(tools).length > 0) {
    if (!subject?.tool) {
      return [];
    }
    const toolKey = encodeURIComponent(subject.tool);
    if (Object.hasOwn(tools, toolKey)) {
      return tools[toolKey]?.approvers ?? [];
    }
  }
  return plugin?.approvers ?? policy.approvers;
}
