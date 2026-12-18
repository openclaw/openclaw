import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  getGatewayToolCallerModelSource,
  readGatewayNativeWebSearchSelection,
  type GatewayNativeWebSearchSelection,
  type GatewayToolCallerModelSource,
} from "../../agents/tools/gateway-caller-context-state.js";
import {
  readPluginSessionWorkAuthority,
  type PluginSessionWorkAuthority,
} from "../../gateway/plugin-session-work-authority.js";
import { getPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import {
  captureSessionActionModelScope,
  type CapturedSessionActionModelScope,
} from "./session-action-model-scope.js";

export type RuntimeLlmInvocationSource = {
  pluginId?: string;
  nativeSearch?: GatewayNativeWebSearchSelection;
  borrowed: PluginSessionWorkAuthority | undefined;
  caller: GatewayToolCallerModelSource | undefined;
  action: CapturedSessionActionModelScope | undefined;
};

export function resolveRuntimeLlmActionTarget(
  action: CapturedSessionActionModelScope | undefined,
  agentId: string | undefined,
) {
  const requested = normalizeOptionalString(agentId);
  return requested && action?.target?.agentId === normalizeAgentId(requested)
    ? action.target
    : undefined;
}

export function captureRuntimeLlmInvocationSource(pluginId?: string): RuntimeLlmInvocationSource {
  const borrowed = readPluginSessionWorkAuthority();
  const caller = getGatewayToolCallerModelSource();
  const nativePluginId =
    normalizeOptionalString(getPluginRuntimeGatewayRequestScope()?.pluginId) ??
    normalizeOptionalString(pluginId);
  return {
    pluginId: nativePluginId,
    borrowed,
    caller,
    nativeSearch: borrowed ? undefined : readGatewayNativeWebSearchSelection(nativePluginId),
    action: !borrowed && !caller ? captureSessionActionModelScope(pluginId) : undefined,
  };
}
