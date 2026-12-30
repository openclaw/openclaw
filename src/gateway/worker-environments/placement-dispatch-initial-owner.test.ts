import { expect, it, vi } from "vitest";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import { preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import * as support from "./service.test-support.js";

support.setupWorkerEnvironmentServiceSuite();

it.each(["active", "cancelled", "input cancelled"] as const)(
  "keeps initial input with its live dispatch across an unpublished prepared claim (%s)",
  async (outcome) => {
    const { harness, placements, ready, request } = await preparedHarness();
    const refreshGate = createEnteredGate();
    const refresh = vi.mocked(harness.environments.refreshPreparedEnvironment);
    const original = refresh.getMockImplementation()!;
    refresh.mockImplementation(async (params) => {
      await refreshGate.hold();
      params.signal?.throwIfAborted();
      return await original(params);
    });
    const coordinator = coordinateWorkerPlacementDispatch(
      harness.service,
      (_request, run, _authorize, signal) => run(signal),
    );
    const controller = new AbortController();
    const inputController = new AbortController();
    const dispatch = coordinator.dispatch(request, undefined, undefined, controller.signal);
    void dispatch.catch(() => {});
    let input: Promise<unknown> | undefined;
    try {
      await Promise.race([refreshGate.entered, dispatch]);
      const placement = await placements.getAsync(request.sessionId);
      expect(placement).toMatchObject({
        state: "provisioning",
        generation: 2,
        environmentId: ready.environmentId,
      });
      input = coordinator.waitForInitialPlacement(placement!, inputController.signal);
      const settled = vi.fn();
      void input.then(settled, settled);
      await placements.getAsync(request.sessionId);
      expect(settled).not.toHaveBeenCalled();
      if (outcome === "cancelled") {
        controller.abort(new Error("operator stopped setup"));
      }
      if (outcome === "input cancelled") {
        const reason = new Error("operator stopped input");
        inputController.abort(reason);
        await expect(input).rejects.toMatchObject({ name: "AbortError", cause: reason });
      }
      refreshGate.release();
      if (outcome === "active") {
        await expect(input).resolves.toMatchObject({
          state: "active",
          environmentId: ready.environmentId,
        });
        await expect(dispatch).resolves.toMatchObject({ state: "active" });
      } else if (outcome === "cancelled") {
        await expect(input).rejects.toThrow("operator stopped setup");
        await expect(dispatch).rejects.toThrow("operator stopped setup");
      } else {
        await expect(dispatch).resolves.toMatchObject({ state: "active" });
      }
    } finally {
      refreshGate.release();
      await Promise.allSettled([dispatch, input]);
    }
  },
);
