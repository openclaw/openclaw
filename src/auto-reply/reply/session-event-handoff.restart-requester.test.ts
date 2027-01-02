import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { createGatewayMethodRegistry } from "../../gateway/methods/registry.js";
import { createGatewayInstanceRuntime } from "../../gateway/server-instance-runtime.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { findDeliveryIntentOwner } from "../../infra/outbound/delivery-queue-storage.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../../plugins/runtime.js";
import * as gatewayWork from "../../process/gateway-work-admission.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import { configureEventState, runEventFixture } from "./session-event.test-support.js";

const admitted = vi.hoisted(() => ({
  execution: [] as unknown[],
  hold: undefined as Promise<void> | undefined,
}));
// mock-isolation: Record the admitted turn's host execution, then stop before the model runs.
vi.mock("../dispatch.js", () => ({
  dispatchInboundMessageWithRoutedChannelDispatcher: vi.fn(
    async (params: { replyOptions?: { internalEventExecution?: unknown } }) => {
      admitted.execution.push(params.replyOptions?.internalEventExecution);
      const execution = params.replyOptions?.internalEventExecution as SessionEventExecution;
      execution.onStarted("resume-run");
      execution.onStarted("resume-run");
      await admitted.hold;
      throw new Error("stop after admission");
    },
  ),
}));

const scope = { agentId: "main", sessionKey: "agent:main:restart-requester" };
const latest = { channel: "telegram", to: "-100002" };
const requester = { channel: "telegram", to: "123", threadId: 77, accountId: "bot" };

it.for([
  {
    name: "a restart resume on the requester's saved route",
    options: { source: "restart", deliveryContext: requester, restartReplyToId: "10" },
    restartRequester: { replyToId: "10" },
  },
  {
    name: "a restart resume that only shows typing",
    notice: false,
    options: { source: "restart", deliveryContext: requester, restartReplyToId: "10" },
    restartRequester: { replyToId: "10" },
  },
  {
    name: "a restart resume on the saved route without an anchor",
    options: { source: "restart", deliveryContext: requester },
    restartRequester: { replyToId: undefined },
  },
  {
    name: "a restart resume on the session's latest route",
    options: { source: "restart", restartReplyToId: "10" },
    restartRequester: undefined,
  },
  {
    name: "a non-restart event with a route",
    options: { source: "exec", deliveryContext: requester, restartReplyToId: "10" },
    restartRequester: undefined,
  },
  {
    name: "a silent recovery",
    options: { source: "restart", deliver: false },
    restartRequester: undefined,
  },
  {
    name: "a Discord channel",
    options: { source: "restart", deliveryContext: { channel: "discord", to: "channel:123" } },
    restartRequester: { replyToId: undefined },
  },
] as const)(
  "marks the restart requester only for $name",
  ({ options, restartRequester, ...row }, { signal, onTestFinished }) =>
    runEventFixture("restart-requester", onTestFinished, async (state) => {
      await configureEventState(state);
      await replaceSessionEntry(scope, {
        sessionId: "restart-requester",
        lifecycleRevision: "rev",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({ context: latest }),
        permissionMode: "full",
      });
      admitted.execution = [];
      try {
        const expectedTarget = await captureSessionEventTargetForHost(
          scope.agentId,
          scope.sessionKey,
        );
        const stop = vi.fn();
        const startTyping = vi.fn(() => stop);
        const sendNotice = vi.fn(async () => ({ suppressed: false }));
        const notice = !("notice" in row);
        const receipt = enqueueSessionEventForHost("Resume interrupted work", {
          ...scope,
          expectedTarget,
          restartProgress: { startTyping, ...(notice && { sendNotice }) },
          ...options,
        });
        await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
          error: expect.stringContaining("stop after admission"),
        });
        expect(admitted.execution).toHaveLength(1);
        const execution = admitted.execution[0] as SessionEventExecution;
        if (options.source === "restart" && !("deliver" in options)) {
          const route = "deliveryContext" in options ? options.deliveryContext : latest;
          expect(sendNotice).toHaveBeenCalledTimes(notice ? 1 : 0);
          if (notice) {
            expect(sendNotice).toHaveBeenCalledWith(
              expect.objectContaining({
                ...route,
                text: "Resumed after gateway restart.",
                replyToId: restartRequester?.replyToId,
              }),
            );
          }
          expect(startTyping).toHaveBeenCalledTimes(1);
          expect(startTyping).toHaveBeenCalledWith(
            expect.objectContaining({ ...route, runId: "resume-run" }),
          );
          expect(stop).toHaveBeenCalledTimes(1);
        } else {
          expect(sendNotice).not.toHaveBeenCalled();
          expect(startTyping).not.toHaveBeenCalled();
        }
        expect(execution.restartRequester).toEqual(restartRequester);
      } finally {
        resetSystemEventsForTest();
        gatewayWork.resetGatewayWorkAdmission();
      }
    }),
);

it("acknowledges the resume notice the Gateway delivers", ({ signal, onTestFinished }) =>
  runEventFixture("restart-requester-notice", onTestFinished, async (state) => {
    await configureEventState(state);
    await replaceSessionEntry(scope, {
      sessionId: "restart-requester",
      lifecycleRevision: "rev",
      updatedAt: 1,
      delivery: normalizeSessionDeliveryState({ context: latest }),
      permissionMode: "full",
    });
    admitted.execution = [];
    const visibleSend = vi.fn();
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: "telegram",
        label: "Telegram",
        config: { listAccountIds: () => ["bot"], isConfigured: () => true },
      }),
      outbound: {
        deliveryMode: "direct",
        resolveTarget: ({ to }) => ({ ok: true, to: to?.trim() ?? "" }),
        sendText: async (ctx) => {
          await ctx.onPlatformSendDispatch?.();
          visibleSend(ctx.to, ctx.text);
          return { channel: "telegram", messageId: `telegram-${visibleSend.mock.calls.length}` };
        },
      },
    };
    const registry = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
      null,
      "default",
    );
    const context = {
      deps: {},
      getRuntimeConfig: () => ({ channels: { telegram: { enabled: true } } }),
    } as unknown as GatewayRequestContext;
    const runtime = createGatewayInstanceRuntime({
      getContext: () => context,
      getMethodRegistry: () => createGatewayMethodRegistry([]),
      isDispatchAvailable: () => true,
    });
    const delivered = createDeferred();
    admitted.hold = delivered.promise;
    const notices: Array<{ idempotencyKey: string; sent: Promise<{ suppressed: boolean }> }> = [];
    try {
      const expectedTarget = await captureSessionEventTargetForHost(
        scope.agentId,
        scope.sessionKey,
      );
      const receipt = enqueueSessionEventForHost("Resume interrupted work", {
        ...scope,
        expectedTarget,
        source: "restart",
        deliveryContext: requester,
        restartProgress: {
          sendNotice: (params) => {
            const sent = runtime.lifecycle.sendNotice(params).finally(() => delivered.resolve());
            notices.push({ idempotencyKey: params.idempotencyKey, sent });
            return sent;
          },
        },
      });
      await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
        error: expect.stringContaining("stop after admission"),
      });
      expect(notices).toHaveLength(1);
      const [notice] = notices;
      await expect(notice?.sent).resolves.toEqual({ suppressed: false });
      expect(visibleSend.mock.calls).toEqual([["123", "Resumed after gateway restart."]]);
      expect(await findDeliveryIntentOwner(notice?.idempotencyKey ?? "")).toMatchObject({
        status: "completed",
      });
    } finally {
      admitted.hold = undefined;
      runtime.close();
      restoreActivePluginRegistrySnapshot(registry);
      resetSystemEventsForTest();
      gatewayWork.resetGatewayWorkAdmission();
    }
  }));
