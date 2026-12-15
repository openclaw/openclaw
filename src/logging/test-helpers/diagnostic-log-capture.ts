import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
  hasPendingInternalDiagnosticEvent,
  onInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";

type CapturedDiagnosticLogRecord = Extract<DiagnosticEventPayload, { type: "log.record" }>;

async function flushDiagnosticLogRecords(): Promise<void> {
  for (let index = 0; index < 128; index += 1) {
    if (!hasPendingInternalDiagnosticEvent((event) => event.type === "log.record")) {
      return;
    }
    await yieldToEventLoop();
  }
}

export function createDiagnosticLogRecordCapture() {
  const records: CapturedDiagnosticLogRecord[] = [];
  const unsubscribe = onInternalDiagnosticEvent((event) => {
    if (event.type === "log.record") {
      records.push(event);
    }
  });

  return {
    records,
    flush: flushDiagnosticLogRecords,
    cleanup: unsubscribe,
  };
}
