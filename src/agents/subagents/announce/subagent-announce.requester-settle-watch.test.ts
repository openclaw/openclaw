import "./subagent-announce.requester-settle-dispatch-mocks.test-support.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { bindGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import {
  deliver,
  registryRead,
  settledChild,
  wakeParams,
  useRequesterSettleDispatchFixture,
  createRequesterSettleContext as createContext,
} from "./subagent-announce.requester-settle-dispatch.test-support.js";
import { maybeWakeRequesterAfterAllChildrenSettled } from "./subagent-announce.requester-settle-wake.js";

describe("requester settle watch admission", () => {
  useRequesterSettleDispatchFixture();
  afterEach(() => clearRuntimeConfigSnapshot());

  it("waits for requester startup preparation before reserving a delivery attempt", async () => {
    setRuntimeConfigSnapshot({});
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const child = settledChild();
    const pendingState = structuredClone(child.requesterSettleWake);
    const preparation = createDeferredCore();
    const preparationObserved = createDeferredCore();
    const context = createContext();
    context.agentDatabaseStartup = {
      hasPendingAgents: true,
      registerInputRecovery: () => {},
      isAgentInputRecoveryPending: () => false,
      waitForAgentPreparation: (agentId) => {
        expect(agentId).toBe("main");
        preparationObserved.resolve();
        return preparation.promise;
      },
    };
    bindGatewayContextResolver(child, () => context);
    registryRead.listSubagentRunsForRequester.mockReturnValue([child]);
    deliver.mockResolvedValue({ delivered: true, path: "direct" });
    const completeBatch = vi.fn();
    const wake = maybeWakeRequesterAfterAllChildrenSettled(wakeParams(child, completeBatch));
    try {
      await expect(
        Promise.race([
          preparationObserved.promise.then(() => "preparing"),
          wake.then(() => "completed"),
        ]),
      ).resolves.toBe("preparing");
      expect(deliver).not.toHaveBeenCalled();
      expect(completeBatch).not.toHaveBeenCalled();
      expect(child.requesterSettleWake).toEqual(pendingState);

      preparation.resolve();
      await expect(wake).resolves.toBe(true);
      expect(completeBatch).toHaveBeenCalledOnce();
    } finally {
      preparation.resolve();
      await wake;
    }
  });
});
