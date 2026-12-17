export type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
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

type InternalDiagnosticListener = Parameters<
  NonNullable<
    import("openclaw/plugin-sdk/plugin-entry").OpenClawPluginServiceContext["internalDiagnostics"]
  >["onEvent"]
>[0];
export type InternalDiagnosticEventPayload = Parameters<InternalDiagnosticListener>[0];

type PluginMetricsListener = Parameters<
  NonNullable<
    NonNullable<
      import("openclaw/plugin-sdk/plugin-entry").OpenClawPluginServiceContext["internalDiagnostics"]
    >["onPluginMetrics"]
  >
>[0];
export type PluginMetricFamily = Parameters<PluginMetricsListener["record"]>[0];
