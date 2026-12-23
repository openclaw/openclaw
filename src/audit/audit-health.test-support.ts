import { expect, onTestFinished, vi } from "vitest";
import {
  onTrustedInternalDiagnosticEvent,
  type DiagnosticEventPayload,
} from "../infra/diagnostic-events.js";

export type AuditHealthEvent = Extract<DiagnosticEventPayload, { type: "audit.health" }>;

export function observeAuditHealth() {
  const events: AuditHealthEvent[] = [];
  const stop = onTrustedInternalDiagnosticEvent(
    (event) => {
      if (event.type === "audit.health") {
        events.push(event);
      }
    },
    { include: ["audit.health"] },
    { includePrivateData: false },
  );
  onTestFinished(stop);
  return {
    events,
    stop,
    async waitFor(predicate: (event: AuditHealthEvent) => boolean) {
      await vi.waitFor(() => {
        expect(events.some(predicate)).toBe(true);
      });
      return events.findLast(predicate)!;
    },
  };
}
