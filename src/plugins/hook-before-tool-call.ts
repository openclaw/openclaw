import { cloneHookIsolationValue } from "./hook-isolation.js";
import type { PluginHookBeforeToolCallResult, PluginHookRegistration } from "./hook-types.js";
import { getPluginValueInstance, pluginInstanceState } from "./plugin-instance-scope.js";
export function mergeBeforeToolCall(
  acc: PluginHookBeforeToolCallResult | undefined,
  next: PluginHookBeforeToolCallResult,
  reg: PluginHookRegistration<"before_tool_call">,
): PluginHookBeforeToolCallResult {
  if (acc?.block === true) {
    return acc;
  }
  let requireApproval = acc?.requireApproval;
  let params = next.params ?? acc?.params;
  if (requireApproval) {
    params = acc?.params;
  } else if (next.requireApproval) {
    requireApproval = { ...next.requireApproval, pluginId: reg.pluginId };
    const owner = getPluginValueInstance(reg.handler);
    if (owner?.pluginId === reg.pluginId) {
      pluginInstanceState.values.setHost(requireApproval, owner);
    }
    // Approval covers one detached snapshot. Later hooks may still
    // block, but they cannot change what the operator reviewed.
    if (params !== undefined) {
      params = cloneHookIsolationValue("before_tool_call", params);
    }
  }
  return {
    params,
    block: next.block === true ? true : undefined,
    blockReason: next.blockReason ?? acc?.blockReason,
    requireApproval,
  };
}
