import { expect, it, vi } from "vitest";
import { createMetricsHarness, expectMetrics, scrapeMetrics } from "./service.test-helpers.js";

vi.mock("openclaw/plugin-sdk/gateway-request-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-request-authority")>()),
  getGatewayRequestAuthorityV1: () => ({ scopes: ["operator.read"] }),
}));

const sample = {
  type: "audit.health" as const,
  rows: {
    accepted: 7,
    rejected_full: 2,
    rejected_stopped: 0,
    rejected_invalid: 1,
    acknowledged: 4,
    failed: 1,
    unconfirmed: 1,
    shutdown: 1,
  },
  retrySchedules: 3,
  unknownOutcomes: 3,
  maintenanceErrors: 1,
  writers: 1,
  pendingRequests: 1,
  pendingRows: 2,
  inFlightRows: 2,
  retryingWriters: 0,
  oldestPendingMs: 125,
  bufferedRunStarts: 4,
  pendingRunTerminals: 1,
  oldestBufferedStartMs: 250,
};

it("scrapes only internal audit totals and current backlog without recounting snapshots", () => {
  const harness = createMetricsHarness();
  try {
    harness.record(sample, { trusted: false });
    harness.record(sample, { trusted: true });
    expect(scrapeMetrics(harness.handler)).not.toContain("openclaw_audit_");
    harness.record(sample, { trusted: false, internal: true });
    harness.record(sample, { trusted: false, internal: true });
    const text = scrapeMetrics(harness.handler);
    expectMetrics(text)(`
      openclaw_audit_writer_rows_total{outcome="accepted"} 7
      openclaw_audit_writer_rows_total{outcome="unconfirmed"} 1
      openclaw_audit_writer_rows_total{outcome="shutdown"} 1
      openclaw_audit_writer_retries_total 3
      openclaw_audit_writer_unknown_outcomes_total 3
      openclaw_audit_writer_maintenance_errors_total 1
      openclaw_audit_writer_pending_requests 1
      openclaw_audit_writer_pending_rows 2
      openclaw_audit_writer_in_flight_rows 2
      openclaw_audit_writer_oldest_pending_seconds 0.125
      openclaw_audit_buffered_run_starts 4
      openclaw_audit_oldest_buffered_start_seconds 0.25
    `);
    expect(
      text.split("\n").filter((line) => line.startsWith("openclaw_audit_writer_rows_total{")),
    ).toHaveLength(8);
    harness.record(
      {
        ...sample,
        rows: { ...sample.rows, accepted: 8, acknowledged: 5 },
        pendingRows: 0,
        inFlightRows: 0,
        oldestPendingMs: 0,
      },
      { trusted: false, internal: true },
    );
    expectMetrics(scrapeMetrics(harness.handler))(`
      openclaw_audit_writer_rows_total{outcome="accepted"} 8
      openclaw_audit_writer_rows_total{outcome="acknowledged"} 5
      openclaw_audit_writer_pending_rows 0
      openclaw_audit_writer_oldest_pending_seconds 0
    `);
  } finally {
    harness.stop();
  }
});
