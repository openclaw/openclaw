import { beforeAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readRestartSentinel, writeRestartSentinel } from "../../infra/restart-sentinel.js";
import {
  resetGatewayRestartStateForInProcessRestart,
  setPreRestartDeferralCheck,
} from "../../infra/restart.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { gatewayRequest } from "../request-frame.test-support.js";
import { createRestartSentinelSessionFixture } from "../server-restart-sentinel.test-support.js";
import { restartHandlers } from "./restart.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

let config: OpenClawConfig;
const emitted = vi.fn();
async function restart(params: Record<string, unknown>, guard?: () => void) {
  let result: unknown;
  await restartHandlers["gateway.restart.request"]!({
    req: gatewayRequest("restart-owner", "gateway.restart.request", params),
    params,
    context: { getRuntimeConfig: () => config },
    sessionMutationCommitGuard: guard,
    respond: (ok, value, error) => {
      if (!ok) {
        throw new Error(error?.message);
      }
      result = value;
    },
  } as GatewayRequestHandlerOptions);
  return result;
}

beforeAll(async () => {
  await writeRestartSentinel({ kind: "restart", status: "ok", ts: 1 });
});

beforeEach(() => {
  config = { commands: { ownerAllowFrom: ["owner"] } };
  vi.useFakeTimers();
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  emitted.mockClear();
  process.on("SIGUSR2", emitted);
});
afterEach(() => {
  process.off("SIGUSR2", emitted);
  resetGatewayRestartStateForInProcessRestart();
  resetGatewayWorkAdmission();
  setPreRestartDeferralCheck(() => 0);
  vi.useRealTimers();
});

it.each([
  ["non-owner", "other", "current owner principal"],
  ["disabled", "owner", "commands.restart=false"],
  ["requester-revoked", "owner", "requester revoked"],
])("refuses %s without restarting", async (change, senderId, error) => {
  if (change === "disabled") {
    config.commands!.restart = false;
  }
  await expect(
    restart(
      { requester: { channel: "slack", senderId } },
      change === "requester-revoked"
        ? () => {
            throw new Error("requester revoked");
          }
        : undefined,
    ),
  ).rejects.toThrow(error);
  await vi.advanceTimersByTimeAsync(0);
  expect(emitted).not.toHaveBeenCalled();
});

it.each(["owner", "restart-policy"])(
  "cancels deferred restart when %s authority changes",
  async (change) => {
    let activeWork = 1;
    setPreRestartDeferralCheck(() => activeWork);
    expect(await restart({ requester: { channel: "slack", senderId: "owner" } })).toMatchObject({
      ok: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    config = {
      commands: {
        ownerAllowFrom: change === "owner" ? [] : ["owner"],
        restart: change !== "restart-policy",
      },
    };
    activeWork = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(emitted).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each([
  ["inherited", undefined, "91"],
  ["channel", { channel: "telegram" }, "89"],
  ["recipient", { channel: "telegram", to: "123", threadId: "90" }, "90"],
] as const)(
  "persists the merged restart route with its owner for a %s request",
  async (_, deliveryContext, threadId) => {
    const sessionKey = deliveryContext
      ? "agent:main:restart-notice:thread:89"
      : "agent:main:restart-notice";
    const lookup = await import("../session-utils-store-worker.js");
    using read = vi
      .spyOn(lookup, "loadGatewaySessionEntryReadOnlyInWorker")
      .mockImplementation(async ({ key }) => ({
        ...createRestartSentinelSessionFixture(key, {
          sessionId: key,
          updatedAt: 1,
          delivery: normalizeSessionDeliveryState({
            context: !deliveryContext
              ? { channel: "telegram", accountId: "work", to: "123", threadId }
              : key === sessionKey
                ? { channel: "telegram", accountId: "work" }
                : { channel: "telegram", to: "123" },
          }),
        }),
        agentId: "main",
      }));
    const lifecycle = await import("../../infra/outbound/lifecycle-notice-route.js");
    const target = { channel: "telegram", to: "123", accountId: "work" };
    const noticeThread = { ...target, threadId, ownerId: "original-bot" };
    using capture = vi
      .spyOn(lifecycle, "captureRestartNoticeThread")
      .mockResolvedValue(noticeThread);
    setPreRestartDeferralCheck(() => 0);
    const done = createDeferredCore();
    process.once("SIGUSR2", () => done.resolve());
    expect(await restart({ sessionKey, deliveryContext })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    await done.promise;
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      config,
      expect.objectContaining(deliveryContext ? target : { ...target, threadId }),
      deliveryContext ? threadId : undefined,
    );
    expect(read.mock.calls.map(([request]) => request.key)).toEqual(
      deliveryContext ? [sessionKey, "agent:main:restart-notice"] : [sessionKey],
    );
    const payload = (await readRestartSentinel())?.payload;
    expect(payload?.stats?.noticeThread).toEqual(noticeThread);
    expect(payload?.deliveryContext).toEqual(target);
    expect(payload?.threadId).toBe(threadId);
    expect(emitted).toHaveBeenCalledOnce();
  },
);

it("persists the requesting session's completion notice before the runtime restart", async () => {
  setPreRestartDeferralCheck(() => 0);
  const done = createDeferredCore();
  process.once("SIGUSR2", () => done.resolve());
  const sessionKey = "agent:main:restart-notice";
  expect(
    await restart({
      reason: "gateway.restart.agent",
      sessionKey,
      deliveryContext: { channel: "webchat" },
      note: "Requested maintenance restart",
    }),
  ).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(0);
  await done.promise;
  expect((await readRestartSentinel())?.payload).toMatchObject({
    kind: "restart",
    sessionKey,
    message: "Requested maintenance restart",
    stats: { mode: "gateway.restart", reason: "gateway.restart.agent" },
  });
  expect(emitted).toHaveBeenCalledOnce();
});
