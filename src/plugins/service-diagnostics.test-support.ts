import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import { createPluginServiceDiagnostics } from "./service-diagnostics.js";

export function createExporterDiagnosticsForTest(
  pluginId: "diagnostics-otel" | "diagnostics-prometheus",
) {
  const lease = createPluginRuntimeCapabilityLease(pluginId);
  const diagnostics = createPluginServiceDiagnostics(
    {
      id: pluginId,
      pluginId,
      origin: "bundled",
      source: "test",
      service: { id: pluginId, start() {} },
    },
    lease,
  )!;
  return { lease, diagnostics };
}
