import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context-state.js";
import type { GatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.types.js";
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
  caller: GatewayToolCallerIdentity | undefined;
  action: CapturedSessionActionModelScope | undefined;
};

export function captureRuntimeLlmInvocationSource(pluginId?: string): RuntimeLlmInvocationSource {
  const borrowed = readPluginSessionWorkAuthority();
  const caller = getGatewayToolCallerIdentity();
  return {
    borrowed,
    caller,
    action: !borrowed && !caller ? captureSessionActionModelScope(pluginId) : undefined,
  };
}
