import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createChannelMessageAdapterFromOutbound } from "../channels/message/outbound-bridge.js";
import type { ChannelOutboundAdapter } from "../channels/plugins/types.public.js";
import type { CliDeps } from "../cli/deps.types.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import type * as deliveryTarget from "../cron/isolated-agent/delivery-target.js";
import type { CronFailureNotificationDelivery } from "../cron/types.js";
import { installDeliveryQueueTmpDirHooks } from "../infra/outbound/delivery-queue.test-helpers.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import type * as confirmedVisible from "../sessions/confirmed-visible-message.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { sendGatewayCronFailureAlert } from "./server-cron-notifications.js";

// mock-isolation: target resolution and history writes are stubbed; cron send, outbound

const mocks = vi.hoisted(() => ({
  commitConfirmedVisibleMessage: vi.fn<typeof confirmedVisible.commitConfirmedVisibleMessage>(),
}));
vi.mock("../sessions/confirmed-visible-message.js", async (importOriginal) => ({
  ...(await importOriginal<typeof confirmedVisible>()),
  commitConfirmedVisibleMessage: mocks.commitConfirmedVisibleMessage,
}));
vi.mock("../cron/isolated-agent/delivery-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof deliveryTarget>()),
  resolveDeliveryTarget: vi.fn(async () => ({
    ok: true,
    channel: "matrix",
    to: "!ops:example",
    mode: "explicit",
  })),
}));

const fixtures = installDeliveryQueueTmpDirHooks();
const never = () => new Promise<never>(() => {});

function stallPoint() {
  let reached = () => {};
  const promise = new Promise<void>((resolve) => {
    reached = resolve;
  });
  return {
    promise,
    stall: () => {
      reached();
      return never();
    },
  };
}

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", fixtures.tmpDir());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  resetGatewayWorkAdmission();
});
afterEach(() => {
  vi.useRealTimers();
  closeOpenClawAgentDatabasesForTest();
  vi.unstubAllEnvs();
  resetPluginRuntimeStateForTest();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function registerChannel(sendText: ChannelOutboundAdapter["sendText"]) {
  const outbound: ChannelOutboundAdapter = { deliveryMode: "direct", sendText };
  const message = createChannelMessageAdapterFromOutbound({ id: "matrix", outbound });
  const plugin = { ...createOutboundTestPlugin({ id: "matrix", outbound }), message };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "matrix", source: "test", plugin }]));
}

async function sendPastDeadline(stalled: Promise<void>) {
  const onDeliverySettled = vi.fn(async (_outcome: CronFailureNotificationDelivery) => {});
  const delivery = sendGatewayCronFailureAlert({
    job: makeCronJob({ delivery: { mode: "announce", channel: "matrix", to: "!ops:example" } }),
    channel: "matrix",
    to: "!ops:example",
    mode: "announce",
    deps: {} as CliDeps,
    logger: { warn: vi.fn() },
    resolveCronAgent: () => ({ agentId: "main", cfg: {} }),
    payload: { text: "Nightly backup failed" },
    routing: { defaultAgentId: "main" },
    onDeliverySettled,
  }).catch(() => undefined);
  await stalled;
  await vi.advanceTimersByTimeAsync(10_000);
  await delivery;
  return onDeliverySettled.mock.calls.map(([outcome]) => outcome.status);
}

it("records an acknowledged alert as delivered when history recording outlives the deadline", async () => {
  const history = stallPoint();
  registerChannel(async () => ({ channel: "matrix", messageId: "alert-1" }));
  mocks.commitConfirmedVisibleMessage.mockImplementation(history.stall);
  expect(await sendPastDeadline(history.promise)).toEqual(["delivered"]);
});

it("records an alert whose provider request outlives the deadline as unknown", async () => {
  const provider = stallPoint();
  registerChannel(async ({ onPlatformSendDispatch }) => {
    await onPlatformSendDispatch?.();
    return await provider.stall();
  });
  expect(await sendPastDeadline(provider.promise)).toEqual(["unknown"]);
});

it.each([
  { owners: ["matrix:!ops:example"], sent: 1, status: "delivered" },
  { owners: ["matrix:!other:example"], sent: 0, status: "not-delivered" },
])("sends an owner notice only to a listed owner: $status", async ({ owners, sent, status }) => {
  const sendText = vi.fn(async () => ({ channel: "matrix", messageId: "notice-1" }));
  registerChannel(sendText);
  mocks.commitConfirmedVisibleMessage.mockResolvedValue(undefined as never);
  const onDeliverySettled = vi.fn(async (_outcome: CronFailureNotificationDelivery) => {});
  await sendGatewayCronFailureAlert({
    job: makeCronJob({}),
    channel: "last",
    target: "owner",
    listedOwnerOnly: true,
    mode: "announce",
    deps: {} as CliDeps,
    logger: { warn: vi.fn() },
    resolveCronAgent: () => ({
      agentId: "main",
      cfg: { commands: { ownerAllowFrom: owners } },
    }),
    payload: { text: "Nightly backup cannot start" },
    routing: { defaultAgentId: "main" },
    onDeliverySettled,
  }).catch(() => undefined);
  expect(sendText).toHaveBeenCalledTimes(sent);
  expect(onDeliverySettled.mock.lastCall?.[0].status).toBe(status);
});
