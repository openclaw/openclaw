import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-errors.js";
import { restoreTimersAndMocks } from "../test-utils/mock-cleanup.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { retryScheduledTaskLeaseRead } from "./schtasks-sqlite.js";

const transientError = () => Object.assign(new Error("IOERR_TRUNCATE"), { errcode: 1546 });
const maintenanceError = new StateDatabaseOfflineMaintenanceError("fixture.sqlite", "maintenance");
const admissionError = new StateDatabaseAdmissionPendingError("fixture.sqlite", "schema admission");

beforeEach(() => {
  mockProcessPlatform("win32");
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
});

afterEach(restoreTimersAndMocks);

it("recovers an asynchronous lease read within the retry budget after a forward wall-clock step", async () => {
  const read = vi
    .fn()
    .mockImplementationOnce(() => {
      throw transientError();
    })
    .mockImplementationOnce(() => {
      throw transientError();
    })
    .mockReturnValue("lease");
  const settled = vi.fn();
  const result = retryScheduledTaskLeaseRead(async () => read()).then(settled, settled);
  vi.setSystemTime(Date.now() + 20_000);
  await vi.advanceTimersByTimeAsync(200);
  await result;
  expect(settled).toHaveBeenCalledExactlyOnceWith("lease");
  expect(read).toHaveBeenCalledTimes(3);
});

it.each([transientError(), maintenanceError, admissionError])(
  "exhausts the retry budget for %s after a backward wall-clock step",
  async (error) => {
    const rejected = vi.fn();
    const result = retryScheduledTaskLeaseRead(() => {
      throw error;
    }).catch(rejected);
    try {
      await vi.advanceTimersByTimeAsync(100);
      vi.setSystemTime(Date.now() - 20_000);
      await vi.advanceTimersByTimeAsync(14_800);
      expect(rejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(error);
    } finally {
      await vi.advanceTimersByTimeAsync(20_000);
      await result;
    }
  },
);

it.each([
  new StateDatabaseAccessError("unreadable owner"),
  new StateDatabaseMaintenanceScopeError("fixture.sqlite"),
  new AggregateError([maintenanceError, new Error("cleanup failed")]),
])("does not retry a permanent admission or cleanup failure: %s", async (error) => {
  const read = vi.fn().mockRejectedValue(error);
  await expect(retryScheduledTaskLeaseRead(read)).rejects.toBe(error);
  expect(read).toHaveBeenCalledTimes(1);
});
