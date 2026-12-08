import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-maintenance.js";

const mockReadRuntime = vi.hoisted(() => vi.fn());
const mockProbePortUsage = vi.hoisted(() => vi.fn());
const mockReadLegacyGatewayLockIdentity = vi.hoisted(() => vi.fn());

vi.mock("../daemon/service.js", () => ({
  resolveGatewayService: () => ({
    readRuntime: mockReadRuntime,
  }),
}));

vi.mock("../infra/ports-probe.js", () => ({
  probePortUsage: mockProbePortUsage,
}));

vi.mock("../infra/gateway-lock-legacy.js", () => ({
  readLegacyGatewayLockIdentity: mockReadLegacyGatewayLockIdentity,
}));

import {
  assertStaleDoctorGatewayStopped,
  type DoctorStaleGateway,
} from "./doctor-maintenance-stale-service.js";

const STALE: DoctorStaleGateway = {
  version: "2026.12.8",
  buildId: "build-new",
  pid: 37931,
  port: 28789,
};

function makeStopped(overrides: Partial<PreManagedServiceStop> = {}): PreManagedServiceStop {
  return {
    running: true,
    stopped: true,
    ...overrides,
  } as PreManagedServiceStop;
}

describe("assertStaleDoctorGatewayStopped", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockReadLegacyGatewayLockIdentity.mockResolvedValue(null);
  });

  it("waits within stopDeadline while systemd finishes stopping the stale Gateway", async () => {
    mockReadRuntime
      .mockResolvedValueOnce({ status: "unknown", pid: 37931 })
      .mockResolvedValueOnce({ status: "stopped" });
    mockProbePortUsage.mockResolvedValueOnce("busy").mockResolvedValueOnce("free");

    await expect(
      assertStaleDoctorGatewayStopped({
        stale: STALE,
        env: {},
        stopped: makeStopped(),
        stopDeadline: performance.now() + 2_000,
        remainingServiceInspectionMs: () => 2_000,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();

    expect(mockReadRuntime).toHaveBeenCalledTimes(2);
    expect(mockProbePortUsage).toHaveBeenCalledTimes(2);
  });

  it("still throws once stopDeadline expires if the stale Gateway never stops", async () => {
    mockReadRuntime.mockResolvedValue({ status: "unknown", pid: 37931 });
    mockProbePortUsage.mockResolvedValue("busy");

    await expect(
      assertStaleDoctorGatewayStopped({
        stale: STALE,
        env: {},
        stopped: makeStopped(),
        stopDeadline: performance.now() + 30,
        remainingServiceInspectionMs: () => 30,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(
      "Stale Gateway PID 37931 did not stop: service=unknown, PID=37931, port 28789=busy, legacy lock owner=none.",
    );
  });

  it("fails immediately without polling when the service stop was not performed", async () => {
    mockReadRuntime.mockResolvedValue({ status: "running", pid: 37931 });
    mockProbePortUsage.mockResolvedValue("busy");

    await expect(
      assertStaleDoctorGatewayStopped({
        stale: STALE,
        env: {},
        stopped: makeStopped({
          stopped: false,
          serviceMutationSkipMessage: "service ownership unverified",
        }),
        stopDeadline: performance.now() + 5_000,
        remainingServiceInspectionMs: () => 5_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Stale Gateway PID 37931 was not stopped: service ownership unverified");

    expect(mockReadRuntime).toHaveBeenCalledTimes(1);
    expect(mockProbePortUsage).toHaveBeenCalledTimes(1);
  });
});
