import type { GatewayLifecycleMutationMode, GatewayServiceControlArgs } from "./service-types.js";

export function createGatewayLifecycleMutationReporter(
  onMutation: GatewayServiceControlArgs["onMutation"],
): (mode: GatewayLifecycleMutationMode) => void {
  return (mode) => {
    try {
      onMutation?.({ mode });
    } catch {}
  };
}
