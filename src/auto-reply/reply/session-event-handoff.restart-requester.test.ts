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

const admitted = vi.hoisted(() => ({
  execution: [] as unknown[],
  principalTurns: [] as (boolean | undefined)[],
}));
// mock-isolation: Record the admitted turn's host execution, then stop before the model runs.
vi.mock("../dispatch.js", () => ({
  dispatchInboundMessageWithRoutedChannelDispatcher: vi.fn(
    async (params: {
      replyOptions?: { internalEventExecution?: unknown; sessionPrincipalTurn?: boolean };
    }) => {
      admitted.execution.push(params.replyOptions?.internalEventExecution);
      admitted.principalTurns.push(params.replyOptions?.sessionPrincipalTurn);
      throw new Error("stop after admission");
    },
  ),
}));

const scope = { agentId: "main", sessionKey: "agent:main:restart-requester" };
const latest = { channel: "telegram", to: "-100002" };
const requester = { channel: "telegram", to: "123" };

it.for(["legacy", "system"] as const)(
  "preserves %s requester selection through restart event admission",
  (kind, { signal, onTestFinished }) =>
    runEventFixture(`restart-custody-${kind}`, onTestFinished, async (state) => {
      await configureEventState(state);
      await replaceSessionEntry(scope, {
        sessionId: "restart-requester",
        updatedAt: 1,
      });
      admitted.principalTurns = [];
      try {
        const expectedTarget = await captureSessionEventTargetForHost(
          scope.agentId,
          scope.sessionKey,
          kind === "system" ? { operatorAuthority: null } : {},
        );
        const receipt = enqueueSessionEventForHost("Resume interrupted work", {
          ...scope,
          expectedTarget,
          source: "restart",
        });
        await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
          error: expect.stringContaining("stop after admission"),
        });
        expect(admitted.principalTurns).toEqual([kind === "legacy"]);
      } finally {
        resetSystemEventsForTest();
        gatewayWork.resetGatewayWorkAdmission();
      }
    }),
);

// Only a restart resume admitted on the interrupted requester's saved route may let its own
// shell calls save that route; a resume on the session's latest route must not.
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
        const receipt = enqueueSessionEventForHost("Resume interrupted work", {
          ...scope,
          expectedTarget,
          ...options,
        });
        await expect(withinTest(receipt.settled, signal)).resolves.toMatchObject({
          error: expect.stringContaining("stop after admission"),
        });
        expect(admitted.execution).toHaveLength(1);
        const execution = admitted.execution[0] as SessionEventExecution;
        expect(execution.restartRequester).toEqual(restartRequester);
      } finally {
        resetSystemEventsForTest();
        gatewayWork.resetGatewayWorkAdmission();
      }
    }),
);
