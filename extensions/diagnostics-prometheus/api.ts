export type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  InternalDiagnosticEventPayload,
} from "openclaw/plugin-sdk/diagnostic-runtime";
export { isInternalDiagnosticEventMetadata } from "openclaw/plugin-sdk/diagnostic-runtime";
export {
  emptyPluginConfigSchema,
  type OpenClawPluginApi,
  type OpenClawPluginHttpRouteHandler,
  type OpenClawPluginService,
  type OpenClawPluginServiceContext,
} from "openclaw/plugin-sdk/plugin-entry";
export { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";

type PluginMetricsListener = Parameters<
  NonNullable<
    NonNullable<
      import("openclaw/plugin-sdk/plugin-entry").OpenClawPluginServiceContext["internalDiagnostics"]
    >["onPluginMetrics"]
  >
>[0];
export type PluginMetricFamily = Parameters<PluginMetricsListener["record"]>[0];
