import type {
  DiagnosticEventMetadata,
  DiagnosticEventPrivateData,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { formatError } from "./service-exporter.js";
import type { OtelLogger } from "./service-types.js";

type InternalDiagnosticListener = Parameters<
  NonNullable<
    import("openclaw/plugin-sdk/plugin-entry").OpenClawPluginServiceContext["internalDiagnostics"]
  >["onEvent"]
>[0];
type InternalDiagnosticEventPayload = Parameters<InternalDiagnosticListener>[0];

type OtelDiagnosticEventPrivateData = DiagnosticEventPrivateData &
  Readonly<{
    hostPluginId?: string;
  }>;

type DiagnosticEvent<K extends InternalDiagnosticEventPayload["type"]> = {
  [Type in K]: Extract<InternalDiagnosticEventPayload, { type: Type }>;
}[K];
export type DiagnosticHandlers = {
  [Type in InternalDiagnosticEventPayload["type"]]?: (
    evt: DiagnosticEvent<Type>,
    metadata: DiagnosticEventMetadata,
    privateData: OtelDiagnosticEventPrivateData,
  ) => unknown;
};

export function createDiagnosticsEventHandler(params: {
  logger: OtelLogger;
  recorders: DiagnosticHandlers;
}) {
  const { logger, recorders } = params;
  return <K extends InternalDiagnosticEventPayload["type"]>(
    evt: DiagnosticEvent<K>,
    metadata: DiagnosticEventMetadata,
    privateData: OtelDiagnosticEventPrivateData,
  ) => {
    try {
      if (Object.hasOwn(recorders, evt.type)) {
        recorders[evt.type]?.(evt, metadata, privateData);
      }
    } catch (err) {
      logger.error(`diagnostics-otel: event handler failed (${evt.type}): ${formatError(err)}`);
    }
  };
}
