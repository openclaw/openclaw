import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readGatewayMaintenanceWork } from "../../infra/gateway-active-work.js";
import { createEmptyCostUsageTotals } from "../../infra/session-cost-usage-totals.js";
import { loadSessionCostSummariesFromCache } from "../../infra/session-cost-usage.js";
import {
  resetGatewayWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  waitForGatewayRootWorkIdle,
} from "../../process/gateway-work-admission.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { freshUsageBatch, invokeUsage, usageReply } from "./usage.test-support.js";
const BASE_USAGE_RANGE = { startDate: "2026-02-01", endDate: "2026-02-02", limit: 10 };
function tokenBatch(count: number, totalTokens = 0) {
  return freshUsageBatch(
    Array.from({ length: count }, () => ({ ...createEmptyCostUsageTotals(), totalTokens })),
  );
}
function readResult(respond: ReturnType<typeof vi.fn>): SessionsUsageResult {
  const [ok, payload] = usageReply(respond);
  expect(ok).toBe(true);
  return payload as SessionsUsageResult;
}
export function registerUsageReadinessTests(
  runSessionsUsageMethod: (
    method: "sessions.usage",
    params: Record<string, unknown>,
    options: Parameters<typeof invokeUsage>[3],
  ) => ReturnType<typeof invokeUsage>,
) {
  const summaryLoader = vi.mocked(loadSessionCostSummariesFromCache);
  it("keeps the request admitted for restart readiness while a read past its time budget still runs", async () => {
    const started = createDeferred();
    const release = createDeferred();
    const respond = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    summaryLoader.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return tokenBatch(1);
    });
    try {
      const lease = expectDefined(
        tryBeginGatewayRootWorkAdmission("ws:sessions.usage"),
        "usage request admission",
      );
      const pending = lease.run(() =>
        runSessionsUsageMethod("sessions.usage", BASE_USAGE_RANGE, { respond }),
      );
      await started.promise;
      await vi.advanceTimersByTimeAsync(15_000);
      await pending.finally(lease.release);
      expect(readResult(respond).partial?.reason).toBe("time-budget");
      expect(readGatewayMaintenanceWork().counts.rootRequests).toBe(1);
      release.resolve();
      await waitForGatewayRootWorkIdle({});
      expect(readGatewayMaintenanceWork().counts.rootRequests).toBe(0);
    } finally {
      release.resolve();
      vi.useRealTimers();
      resetGatewayWorkAdmission();
    }
  });

  it("does not hold restart readiness for background refresh work after a read that finished in budget", async () => {
    const refreshStarted = createDeferred();
    const refresh = createDeferred();
    summaryLoader.mockImplementationOnce(async () => {
      void trackAsyncWork(async () => {
        refreshStarted.resolve();
        await refresh.promise;
      });
      return tokenBatch(1, 123);
    });
    try {
      const lease = expectDefined(
        tryBeginGatewayRootWorkAdmission("ws:sessions.usage"),
        "usage request admission",
      );
      const respond = vi.fn();
      await lease
        .run(() => runSessionsUsageMethod("sessions.usage", BASE_USAGE_RANGE, { respond }))
        .finally(lease.release);
      await refreshStarted.promise;
      expect(readResult(respond).totals.totalTokens).toBe(123);
      expect(readGatewayMaintenanceWork().counts.rootRequests).toBe(0);
    } finally {
      refresh.resolve();
      resetGatewayWorkAdmission();
    }
  });
}
