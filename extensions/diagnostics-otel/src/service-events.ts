import type {
  DiagnosticEventMetadata,
  DiagnosticEventPayload,
  DiagnosticEventPrivateData,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { formatError } from "./service-exporter.js";
import type { OtelLogger } from "./service-types.js";

export type OtelDiagnosticEventPrivateData = DiagnosticEventPrivateData &
  Readonly<{
    localDeliveryScope?: boolean;
    processingStartedAtMs?: number;
    onGroupEnd?: (end: () => void) => void;
    onDispatchEnd?: (end: (outcome?: "skipped" | "error") => void) => void;
    cronJob?: Readonly<{ id: string; name?: string }>;
    hostPluginId?: string;
    workerDatabase?: Readonly<{
      engine: "postgres" | "sqlite";
      failed?: true;
      postgresTiming?: { lockWaitMs?: number; statementMs?: number; commitMs?: number };
    }>;
    retainPostgres?: () => () => void;
    postgres?: {
      traceparent: string;
      failed?: true;
      omitted?: true;
      dropped: number;
      bridgeMs?: number;
      roundTrips?: number;
      statementMs?: number;
      statements: ReadonlyArray<{
        operation: string;
        store: string;
        backendPid?: number;
        namespace?: string;
        collection?: string;
        startedAt: number;
        durationMs: number;
        outcome: "ok" | "error";
      }>;
    };
  }>;

type DiagnosticEvent<K extends DiagnosticEventPayload["type"]> = {
  [Type in K]: Extract<DiagnosticEventPayload, { type: Type }>;
}[K];
export type DiagnosticHandlers = {
  [Type in DiagnosticEventPayload["type"]]?: (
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
  return <K extends DiagnosticEventPayload["type"]>(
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
