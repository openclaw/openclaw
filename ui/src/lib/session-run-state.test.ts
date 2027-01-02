import { describe, expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  gatewayRunStart,
  isSessionRunStateActive,
  sessionRunStartedAt,
} from "./session-run-state.ts";

describe("isSessionRunStateActive", () => {
  it("uses explicit live-run state over stale running status", () => {
    expect(isSessionRunStateActive({ status: "running", hasActiveRun: false })).toBe(false);
    expect(isSessionRunStateActive({ status: "running", hasActiveRun: true })).toBe(true);
  });

  it("keeps terminal status authoritative over stale active flags", () => {
    expect(isSessionRunStateActive({ status: "done", hasActiveRun: true })).toBe(false);
    expect(isSessionRunStateActive({ status: "failed", hasActiveRun: true })).toBe(false);
    expect(isSessionRunStateActive({ status: "killed", hasActiveRun: true })).toBe(false);
    expect(isSessionRunStateActive({ status: "timeout", hasActiveRun: true })).toBe(false);
  });

  it("keeps legacy running status active when no live-run flag exists", () => {
    expect(isSessionRunStateActive({ status: "running" })).toBe(true);
    expect(isSessionRunStateActive({ hasActiveRun: true })).toBe(true);
  });

  it("keeps queued work active before execution starts", () => {
    expect(isSessionRunStateActive({ status: "queued", hasActiveRun: true })).toBe(true);
    expect(isSessionRunStateActive({ status: "queued" })).toBe(true);
  });
});

describe("sessionRunStartedAt", () => {
  const row = {
    key: "agent:main:main",
    kind: "direct",
    hasActiveRun: true,
    activeRunIds: ["live"],
    startedAt: 25_000,
    activeRunStart: { runId: "live", startedAt: 70_000 },
  } satisfies GatewaySessionRow;

  it("uses the owned start with no lastRunId and requires active membership", () => {
    expect(sessionRunStartedAt(row, null)).toBe(70_000);
    expect(sessionRunStartedAt(row, "live")).toBe(70_000);
    const runs = { ...row, activeRunIds: ["live", "other"] };
    expect(sessionRunStartedAt(runs, null)).toBeNull();
    expect(sessionRunStartedAt(runs, "live")).toBe(70_000);
    expect(sessionRunStartedAt({ ...runs, lastRunId: "other" }, "other")).toBeNull();
    expect(sessionRunStartedAt({ ...row, activeRunIds: ["other"] }, "live")).toBeNull();
  });

  it("rejects the previous run's timing while its replacement is queued", () => {
    const replacement = { ...row, status: "queued" as const, activeRunIds: ["next"] };
    expect(sessionRunStartedAt(replacement, "next")).toBeNull();
    expect(sessionRunStartedAt(replacement, null)).toBeNull();
    Reflect.deleteProperty(replacement, "activeRunStart");
    expect(sessionRunStartedAt(replacement, "next")).toBeNull();
    expect(sessionRunStartedAt(replacement, null)).toBeNull();
    expect(sessionRunStartedAt({ ...replacement, lastRunId: "next" }, "next")).toBeNull();
  });

  it("does not revive a retained snapshot from an inactive roster row", () => {
    const state = {
      chatSnapshotStart: {
        sessionKey: row.key,
        runId: "live",
        startedAt: 70_000,
        source: "snapshot" as const,
      },
    };
    expect(gatewayRunStart(row.key, null, { ...row, status: "done" }, state)).toBeUndefined();
    expect(gatewayRunStart(row.key, null, { ...row, hasActiveRun: false }, state)).toBeUndefined();
  });

  it("ignores stale or unusable timing", () => {
    expect(sessionRunStartedAt({ ...row, activeRunIds: undefined }, "live")).toBeNull();
    expect(
      sessionRunStartedAt({ ...row, activeRunIds: undefined, lastRunId: "live" }, "live"),
    ).toBeNull();
    expect(sessionRunStartedAt(row, "other")).toBeNull();
    expect(sessionRunStartedAt({ ...row, lastRunId: "old" }, null)).toBe(70_000);
    expect(sessionRunStartedAt({ ...row, status: "done" }, "live")).toBeNull();
    for (const startedAt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = { ...row, activeRunStart: { runId: "live", startedAt } };
      expect(sessionRunStartedAt(invalid, "live")).toBeNull();
    }
  });
});
