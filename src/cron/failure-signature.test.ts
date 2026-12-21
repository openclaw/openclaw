import { describe, expect, it } from "vitest";
import { normalizeCronFailureSignatureCause } from "./failure-signature.js";

const cause = (error: string, errorReason?: "unknown" | "timeout") =>
  normalizeCronFailureSignatureCause({ error, errorReason });

describe("normalizeCronFailureSignatureCause", () => {
  it("ignores per-run timestamps, labelled ids and elapsed durations", () => {
    const first = cause(
      "2026-11-25T10:00:00Z sync helper (pid=4120, cid=18, req=550e8400-e29b-41d4-a716-446655440000) failed after 12.4s",
    );
    expect(first).toBe("<ts> sync helper (pid=<id>, cid=<id>, req=<id>) failed after <dur>");
    expect(
      cause(
        "2026-11-25 11:05:19.250+00:00 sync helper (pid=9811, cid=99, req=6ba7b810-9dad-11d1-80b4-00c04fd430c8) failed after 3.1s",
      ),
    ).toBe(first);
  });

  it("replaces a labelled UUID whose first group is all decimal", () => {
    const first = cause("sync helper (req=12345678-1111-41d4-a716-446655440000) failed");
    expect(first).toBe("sync helper (req=<id>) failed");
    expect(cause("sync helper (req=12345678-2222-41d4-a716-446655440000) failed")).toBe(first);
  });

  it("dedupes numeric-first UUIDs whose later groups differ", () => {
    const first = cause("sync req=12345678-e29b-41d4-a716-446655440000 failed");
    expect(first).toBe("sync req=<id> failed");
    expect(cause("sync req=87654321-9dad-41d1-80b4-00c04fd430c8 failed")).toBe(first);
  });

  it("keeps endpoints, status codes, resource ids and late differences distinct", () => {
    const distinct = [
      "Local provider unavailable at http://127.0.0.1:11434",
      "Local provider unavailable at http://127.0.0.1:1234",
      "Webhook returned HTTP 401",
      "Webhook returned HTTP 403",
      "GET /reports/550e8400-e29b-41d4-a716-446655440000 failed",
      "GET /reports/6ba7b810-9dad-11d1-80b4-00c04fd430c8 failed",
      `${"x".repeat(400)} missing input A`,
      `${"x".repeat(400)} missing input B`,
    ].map((error) => cause(error));
    expect(new Set(distinct).size).toBe(distinct.length);
  });

  it("lets a generic reason yield to producer detail, then to the error text", () => {
    expect(cause("provider prose 1", "timeout")).toBe("timeout");
    expect(cause("ENOENT: missing helper input", "unknown")).toBe("ENOENT: missing helper input");
    const detail = { kind: "agent-stall", classification: "blocked_tool_call" } as const;
    expect(
      normalizeCronFailureSignatureCause({
        errorReason: "unknown",
        failureNotificationDetail: detail,
        error: "changing prose",
      }),
    ).toBe(detail);
    expect(normalizeCronFailureSignatureCause({ errorReason: "unknown", error: "  " })).toBe(
      "unknown",
    );
  });
});
