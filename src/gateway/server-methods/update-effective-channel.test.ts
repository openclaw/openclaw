import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  areDiagnosticsEnabledForProcess,
  setDiagnosticsEnabledForProcess,
} from "../../infra/diagnostic-events.js";
import type { UpdateChannel } from "../../infra/update-channels.js";
import {
  createGatewayUpdateLifecycle,
  DirtyGitCheckoutError,
  type UpdateCheckLifecycle,
} from "../../infra/update-check-lifecycle.js";
import * as ledger from "../../infra/update-run-ledger.js";
import * as stageTiming from "../../shared/stage-timing.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";

type TestUpdateAvailable = {
  currentVersion: string;
  latestVersion: string;
  channel: string;
} | null;
type TestUpdateSentinel = {
  kind: string;
  status: string;
  ts: number;
  stats: Record<string, unknown>;
} | null;
type TestUpdateSchedule =
  | import("../../../packages/gateway-protocol/src/index.js").UpdateScheduleState
  | null;

const getUpdateAvailableMock = vi.hoisted(() => vi.fn<() => TestUpdateAvailable>(() => null));
const getUpdateEffectiveChannelMock = vi.hoisted(() =>
  vi.fn<() => Promise<UpdateChannel>>(async () => "stable"),
);
const getUpdateScheduleMock = vi.hoisted(() => vi.fn<() => TestUpdateSchedule>(() => null));
const refreshGatewayUpdateStatusMock = vi.hoisted(() =>
  vi.fn<typeof import("../../infra/update-status-schedule.js").refreshGatewayUpdateStatus>(
    async () => {},
  ),
);
const getLatestUpdateRestartSentinelMock = vi.hoisted(() =>
  vi.fn<() => TestUpdateSentinel>(() => null),
);
const refreshLatestUpdateRestartSentinelMock = vi.hoisted(() =>
  vi.fn<() => Promise<TestUpdateSentinel>>(async () => null),
);

vi.mock("../../infra/update-status-state.js", () => ({
  getUpdateAvailable: getUpdateAvailableMock,
  getUpdateSchedule: getUpdateScheduleMock,
}));

vi.mock("../../infra/update-startup.js", () => ({
  getUpdateEffectiveChannel: getUpdateEffectiveChannelMock,
}));

vi.mock("../../infra/update-status-schedule.js", () => ({
  getGatewayUpdateSchedule: () => getUpdateScheduleMock(),
  refreshGatewayUpdateStatus: refreshGatewayUpdateStatusMock,
}));

vi.mock("../server-update-sentinel.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server-update-sentinel.js")>()),
  getLatestUpdateRestartSentinel: getLatestUpdateRestartSentinelMock,
  prepareLatestUpdateRestartSentinel: refreshLatestUpdateRestartSentinelMock,
}));

vi.mock("./validation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./validation.js")>()),
  assertValidParams: () => true,
}));

let previousDiagnostics: boolean;
let lifecycle: UpdateCheckLifecycle;
afterEach(async () => {
  await lifecycle.stop();
  await lifecycle.scheduler.stop();
  vi.restoreAllMocks();
  setDiagnosticsEnabledForProcess(previousDiagnostics);
});

beforeEach(() => {
  lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
  previousDiagnostics = areDiagnosticsEnabledForProcess();
  getUpdateAvailableMock.mockReset();
  getUpdateAvailableMock.mockReturnValue(null);
  getUpdateEffectiveChannelMock.mockReset();
  getUpdateEffectiveChannelMock.mockResolvedValue("stable");
  getUpdateScheduleMock.mockReset();
  getUpdateScheduleMock.mockReturnValue(null);
  refreshGatewayUpdateStatusMock.mockReset();
  refreshGatewayUpdateStatusMock.mockResolvedValue(undefined);
  getLatestUpdateRestartSentinelMock.mockReset();
  getLatestUpdateRestartSentinelMock.mockReturnValue(null);
  refreshLatestUpdateRestartSentinelMock.mockReset();
  refreshLatestUpdateRestartSentinelMock.mockResolvedValue(null);
});

describe("update.status effective channel", () => {
  it("reports the lifecycle-owned channel before the startup schedule is ready", async () => {
    getUpdateEffectiveChannelMock.mockResolvedValueOnce("extended-stable");
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();

    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }
    await handler({
      params: {},
      respond,
      context: { getRuntimeConfig: () => ({ update: {} }) },
    } as never);

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ effectiveChannel: "extended-stable" }),
    );
    expect(refreshGatewayUpdateStatusMock).not.toHaveBeenCalled();
  });

  it("prefers the current config channel over the startup schedule", async () => {
    getUpdateScheduleMock.mockReturnValue({ channel: "beta", autoEnabled: true });
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();
    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }

    await handler({
      params: {},
      respond,
      context: { getRuntimeConfig: () => ({ update: { channel: "dev" } }) },
    } as never);

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ effectiveChannel: "dev" }),
    );
    expect(getUpdateEffectiveChannelMock).not.toHaveBeenCalled();
  });

  it("awaits the current config's checkout refresh before reporting its schedule", async () => {
    const { updateStatusHandlers } = await import("./update-status.js");
    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }
    const config = { update: { channel: "dev" as const } };
    const context = { getRuntimeConfig: () => config };
    const refresh = createDeferred();
    refreshGatewayUpdateStatusMock.mockReturnValueOnce(refresh.promise);
    const respond = vi.fn();
    const checking = handler({
      params: { refreshCheckout: true },
      respond,
      context,
    } as never);
    const schedule = { channel: "dev" as const, autoEnabled: false };
    try {
      await vi.waitFor(() => expect(refreshGatewayUpdateStatusMock).toHaveBeenCalledOnce());
      expect(refreshGatewayUpdateStatusMock.mock.calls[0]?.[0]).toBe(context.getRuntimeConfig);
      expect(getUpdateScheduleMock).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
      getUpdateScheduleMock.mockReturnValue(schedule);
    } finally {
      refresh.resolve();
      await checking;
    }
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ effectiveChannel: "dev", schedule }),
    );
  });

  it("keeps status available when install identity initialization fails", async () => {
    getUpdateEffectiveChannelMock.mockRejectedValueOnce(new Error("probe failed"));
    const warn = vi.fn();
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();

    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }
    await handler({ params: {}, respond, context: { logGateway: { warn } } } as never);

    expect(warn).toHaveBeenCalledWith("update.status install identity failed: probe failed");
    expect(respond).toHaveBeenCalledWith(true, { sentinel: null, updateAvailable: null });
  });

  it.each([
    [new Error("fetch timed out"), "Could not check the latest update. Try again."],
    [
      new DirtyGitCheckoutError(),
      "Resolve local changes in the Git checkout before checking for updates.",
    ],
  ] as const)(
    "rejects an unsuccessful explicit refresh with safe guidance for %s",
    async (error, message) => {
      refreshGatewayUpdateStatusMock.mockRejectedValueOnce(error);
      const { updateStatusHandlers } = await import("./update-status.js");
      const respond = vi.fn();
      const handler = updateStatusHandlers["update.status"];
      if (!handler) {
        throw new Error("update.status handler is unavailable");
      }
      await handler({
        params: { refreshCheckout: true },
        respond,
        context: {
          getRuntimeConfig: () => ({ update: { channel: "dev" } }),
          logGateway: { warn: vi.fn() },
        },
      } as never);
      expect(respond).toHaveBeenCalledWith(false, undefined, {
        code: "UNAVAILABLE",
        message,
      });
    },
  );

  it("prepares the latest update sentinel before responding", async () => {
    getUpdateAvailableMock.mockReturnValueOnce({
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      channel: "latest",
    });
    getLatestUpdateRestartSentinelMock.mockReturnValueOnce({
      kind: "update",
      status: "skipped",
      ts: 1,
      stats: { reason: "restart-health-pending" },
    });
    refreshLatestUpdateRestartSentinelMock.mockResolvedValueOnce({
      kind: "update",
      status: "ok",
      ts: 2,
      stats: { after: { version: "2.0.0" } },
    });
    getUpdateScheduleMock.mockReturnValue({ channel: "beta", autoEnabled: true });
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();

    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }
    await handler({ params: {}, respond } as never);

    expect(refreshLatestUpdateRestartSentinelMock).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sentinel: expect.objectContaining({ kind: "update", status: "ok" }),
        updateAvailable: expect.objectContaining({ latestVersion: "2.0.0" }),
        schedule: expect.objectContaining({ channel: "beta" }),
      }),
    );
    expect(getUpdateEffectiveChannelMock).not.toHaveBeenCalled();
  });

  it("falls back to the cached update sentinel when refresh fails", async () => {
    refreshLatestUpdateRestartSentinelMock.mockRejectedValueOnce(new Error("read failed"));
    getLatestUpdateRestartSentinelMock.mockReturnValueOnce({
      kind: "update",
      status: "skipped",
      ts: 1,
      stats: { reason: "restart-health-pending" },
    });
    const warn = vi.fn();
    const { updateStatusHandlers } = await import("./update-status.js");
    const respond = vi.fn();

    const handler = updateStatusHandlers["update.status"];
    if (!handler) {
      throw new Error("update.status handler is unavailable");
    }
    await handler({ params: {}, respond, context: { logGateway: { warn } } } as never);

    expect(warn).toHaveBeenCalledWith("update.status sentinel refresh failed: read failed");
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ sentinel: expect.objectContaining({ status: "skipped" }) }),
    );
  });
});

it.each([
  { enabled: false, elapsed: 40_000, throws: false },
  { enabled: true, elapsed: 999.9, throws: false },
  { enabled: true, elapsed: 1_000, throws: false },
  { enabled: true, elapsed: 40_000, throws: true },
])("reports slow status phases with %j", async ({ enabled, elapsed, throws }) => {
  const { updateStatusHandlers } = await import("./update-status.js");
  setDiagnosticsEnabledForProcess(enabled);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const createTiming = vi.spyOn(stageTiming, "createStageTimingTracker");
  refreshLatestUpdateRestartSentinelMock.mockImplementationOnce(async () => {
    now += elapsed - 50;
    return null;
  });
  refreshGatewayUpdateStatusMock.mockImplementationOnce(async () => {
    now += 20;
  });
  getUpdateEffectiveChannelMock.mockImplementationOnce(async () => {
    now += 30;
    return "stable";
  });
  const warn = vi.fn(() => {
    if (throws) {
      throw new Error("logger failed");
    }
  });
  const respond = vi.fn();
  await updateStatusHandlers["update.status"]!({
    params: { refreshCheckout: true },
    respond,
    context: { getRuntimeConfig: () => ({}), logGateway: { warn } },
  } as never);
  expect(respond).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ effectiveChannel: "stable" }),
  );
  if (enabled && elapsed >= 1_000) {
    expect(warn).toHaveBeenCalledExactlyOnceWith("update.status: slow request", {
      operation: "update.status",
      elapsedMs: elapsed,
      phaseDurationsMs: {
        sentinel: elapsed - 50,
        checkout: 20,
        identity: 30,
        reconciliation: 0,
        history: 0,
        response: 0,
      },
    });
  } else {
    expect(warn).not.toHaveBeenCalled();
    if (!enabled) {
      expect(createTiming).not.toHaveBeenCalled();
    }
  }
});

it("attributes a failed status history read to its phase and preserves the error", async () => {
  const { updateStatusHandlers } = await import("./update-status.js");
  setDiagnosticsEnabledForProcess(true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const failure = new Error("history unavailable");
  vi.spyOn(ledger, "getUpdateRunStatusAsync").mockImplementationOnce(async () => {
    now += 40_000;
    throw failure;
  });
  const warn = vi.fn();
  await expect(
    updateStatusHandlers["update.status"]!({
      params: {},
      respond: vi.fn(),
      context: { logGateway: { warn } },
    } as never),
  ).rejects.toBe(failure);
  expect(warn).toHaveBeenCalledExactlyOnceWith("update.status: slow request", {
    operation: "update.status",
    elapsedMs: 40_000,
    phaseDurationsMs: { sentinel: 0, checkout: 0, history: 40_000 },
  });
});
