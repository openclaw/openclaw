import type { AgentEventPayload } from "../infra/agent-events.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";

export function collectToolAuditEvents() {
  const prior = captureActivePluginRegistrySnapshot();
  const registry = createEmptyPluginRegistry();
  const events: AgentEventPayload[] = [];
  registry.agentEventSubscriptions.push({
    pluginId: "test-tool-audit",
    source: "test",
    subscription: {
      id: "test-tool-audit",
      streams: ["exec_audit"],
      payload: "metadata",
      handle: (event) => void events.push(event),
    },
  });
  setActivePluginRegistry(registry);
  return {
    registry,
    events,
    [Symbol.dispose]: () => restoreActivePluginRegistrySnapshot(prior),
  };
}
