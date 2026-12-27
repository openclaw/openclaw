import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../../test/helpers/promise.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import * as gatewayWork from "../../process/gateway-work-admission.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import { configureEventState, runEventFixture } from "./session-event.test-support.js";

const admitted = vi.hoisted(() => ({ execution: [] as unknown[] }));
// mock-isolation: Record the admitted turn's host execution, then stop before the model runs.
vi.mock("../dispatch.js", () => ({
  dispatchInboundMessageWithRoutedChannelDispatcher: vi.fn(
    async (params: { replyOptions?: { internalEventExecution?: unknown } }) => {
      admitted.execution.push(params.replyOptions?.internalEventExecution);
      const execution = params.replyOptions?.internalEventExecution as SessionEventExecution;
      execution.onStarted("resume-run");
      execution.onStarted("resume-run");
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
  ({ options, restartRequester }, { signal, onTestFinished }) =>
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
        const receipt = enqueueSessionEventForHost("Resume interrupted work", {
          ...scope,
          expectedTarget,
          restartProgress: { startTyping, sendNotice },
          ...options,
        });
        await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
          error: expect.stringContaining("stop after admission"),
        });
        expect(admitted.execution).toHaveLength(1);
        const execution = admitted.execution[0] as SessionEventExecution;
        if (options.source === "restart" && !("deliver" in options)) {
          const route = "deliveryContext" in options ? options.deliveryContext : latest;
          expect(sendNotice).toHaveBeenCalledTimes(1);
          expect(sendNotice).toHaveBeenCalledWith(
            expect.objectContaining({
              ...route,
              text: "Resumed after gateway restart.",
              idempotencyKey: expect.stringMatching(/^main-session-restart-recovery:resumed:/),
              replyToId: restartRequester?.replyToId,
            }),
          );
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
