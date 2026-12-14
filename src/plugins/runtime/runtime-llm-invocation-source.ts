import {
  getGatewayToolCallerModelSource,
  type GatewayToolCallerModelSource,
} from "../../agents/tools/gateway-caller-context-state.js";
import {
  readPluginSessionWorkAuthority,
  type PluginSessionWorkAuthority,
} from "../../gateway/plugin-session-work-authority.js";
import {
  captureSessionActionModelScope,
  type CapturedSessionActionModelScope,
} from "./session-action-model-scope.js";

export type RuntimeLlmInvocationSource = {
  borrowed: PluginSessionWorkAuthority | undefined;
  caller: GatewayToolCallerModelSource | undefined;
  action: CapturedSessionActionModelScope | undefined;
};

export function captureRuntimeLlmInvocationSource(pluginId?: string): RuntimeLlmInvocationSource {
  const borrowed = readPluginSessionWorkAuthority();
  const caller = getGatewayToolCallerModelSource();
  return {
    borrowed,
    caller,
    action: !borrowed && !caller ? captureSessionActionModelScope(pluginId) : undefined,
  };
}
