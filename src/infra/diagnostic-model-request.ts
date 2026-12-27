import { activeDiagnosticOwners } from "../logging/diagnostic-run-activity-state.js";
import {
  emitTrustedDiagnosticEventWithPrivateData,
  type DiagnosticEventInput,
  type DiagnosticEventMetadata,
  type DiagnosticEventPrivateData,
} from "./diagnostic-events.js";
import {
  CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY,
  markCoreModelRequestLifecycleDiagnosticEvent,
  type CoreModelRequestLifecycleProvenance,
  type CoreModelRequestOwnerGeneration,
} from "./diagnostic-model-request-provenance.js";

type CoreModelRequestStartedEventInput = Omit<
  Extract<DiagnosticEventInput, { type: "model.call.started" }>,
  "observationUnit" | "type"
>;

type CoreModelRequestStartedMetadata = DiagnosticEventMetadata &
  Readonly<{
    [CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY]?: CoreModelRequestLifecycleProvenance;
  }>;

export function emitCoreModelRequestStartedDiagnosticEvent(
  event: CoreModelRequestStartedEventInput,
  generation?: CoreModelRequestOwnerGeneration,
  requestTimeoutMs?: number,
  privateData?: DiagnosticEventPrivateData,
  options?: { auxiliary?: boolean },
): void {
  if (generation) {
    activeDiagnosticOwners.get(generation)?.owner.watchdogAttempt?.requestEvent({
      phase: "start",
      callId: event.callId,
      requestTimeoutMs,
    });
  }
  const startedEvent = {
    ...event,
    type: "model.call.started" as const,
    observationUnit: "request" as const,
  };
  emitTrustedDiagnosticEventWithPrivateData(
    generation
      ? markCoreModelRequestLifecycleDiagnosticEvent(startedEvent, {
          generation,
          phase: "started",
          ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
        })
      : options?.auxiliary
        ? markCoreModelRequestLifecycleDiagnosticEvent(startedEvent, { phase: "auxiliary" })
        : startedEvent,
    privateData,
  );
}

type CoreModelRequestEndedEventInput = Extract<
  DiagnosticEventInput,
  { type: "model.call.completed" | "model.call.error" }
>;

export function emitCoreModelRequestEndedDiagnosticEvent(
  event: CoreModelRequestEndedEventInput,
  generation?: CoreModelRequestOwnerGeneration,
  privateData?: DiagnosticEventPrivateData,
  options?: { auxiliary?: boolean },
): void {
  if (generation) {
    activeDiagnosticOwners
      .get(generation)
      ?.owner.watchdogAttempt?.requestEvent({ phase: "end", callId: event.callId });
  }
  emitTrustedDiagnosticEventWithPrivateData(
    generation
      ? markCoreModelRequestLifecycleDiagnosticEvent(event, { generation, phase: "ended" })
      : options?.auxiliary
        ? markCoreModelRequestLifecycleDiagnosticEvent(event, { phase: "auxiliary" })
        : event,
    privateData,
  );
}

export function resolveCoreModelRequestLifecycleDiagnosticMetadata(
  metadata: DiagnosticEventMetadata,
): CoreModelRequestLifecycleProvenance | undefined {
  return (metadata as CoreModelRequestStartedMetadata)[CORE_MODEL_REQUEST_LIFECYCLE_METADATA_KEY];
}
