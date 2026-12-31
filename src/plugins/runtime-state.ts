import type { PluginInstanceAdmission } from "./plugin-instance.types.js";
import { PLUGIN_REGISTRY_STATE } from "./runtime-state-key.js";
export { getActivePluginRegistryWorkspaceDirFromStateCore as getActivePluginRegistryWorkspaceDirFromState } from "./runtime-workspace-state.js";

export { PLUGIN_REGISTRY_STATE };

type PluginRegistry = import("./registry-types.js").PluginRegistry;
type MemoryCapabilityRegistrar = import("./types.js").OpenClawPluginApi["registerMemoryCapability"];

export type RegistryState = {
  activeRegistry: PluginRegistry | null;
  activeVersion: number;
  registryVersions?: WeakMap<PluginRegistry, number>;
  agentEventBridgeUnsubscribe?: (() => void) | undefined;
  key: string | null;
  workspaceDir: string | null;
  runtimeSubagentMode: "default" | "explicit" | "gateway-bindable";
  importedPluginIds: Set<string>;
  registrationContext?: {
    registry: PluginRegistry;
    pluginId: string;
    instance?: PluginInstanceAdmission;
    registerMemoryCapability?: MemoryCapabilityRegistrar;
  };
  commandRegistryClearTail?: Promise<void>;
  retiredRegistryCleanups?: Map<
    Promise<void>,
    { registry: PluginRegistry; work: import("../shared/async-work-scope.js").AsyncWorkScope }
  >;
};

type GlobalRegistryState = typeof globalThis & {
  [PLUGIN_REGISTRY_STATE]?: RegistryState;
};

export function getPluginRegistryState(): RegistryState | undefined {
  return (globalThis as GlobalRegistryState)[PLUGIN_REGISTRY_STATE];
}

export function getPluginRegistryVersion(registry: PluginRegistry | null): number | undefined {
  return registry ? getPluginRegistryState()?.registryVersions?.get(registry) : undefined;
}

export function getRetiringPluginRegistries(): readonly PluginRegistry[] {
  return [...(getPluginRegistryState()?.retiredRegistryCleanups?.values() ?? [])].map(
    ({ registry }) => registry,
  );
}

export function getActivePluginGatewayNodePolicyRegistry(): PluginRegistry | null {
  return getPluginRegistryState()?.activeRegistry ?? null;
}
