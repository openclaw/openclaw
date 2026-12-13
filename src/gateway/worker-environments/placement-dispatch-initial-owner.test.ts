import { expect, it, vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import { preparedHarness } from "./placement-dispatch-prepared.test-support.js";
import * as support from "./service.test-support.js";

support.setupWorkerEnvironmentServiceSuite();

it.each(["active", "cancelled", "input cancelled"] as const)(
  "keeps initial input with its live dispatch across an unpublished prepared claim (%s)",
  async (outcome) => {
    const { harness, placements, ready, request } = await preparedHarness();
    const claimed = createDeferredCore();
    const finishRefresh = createDeferredCore();
    const refresh = vi.mocked(harness.environments.refreshPreparedEnvironment);
    const original = refresh.getMockImplementation()!;
    refresh.mockImplementation(async (params) => {
      claimed.resolve();
      await finishRefresh.promise;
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
      await Promise.race([claimed.promise, dispatch]);
      const placement = await placements.getAsync(request.sessionId);
      expect(placement).toMatchObject({
        state: "provisioning",
        generation: 2,
        environmentId: ready.environmentId,
      });
      input = coordinator.waitForInitialPlacement(placement!, inputController.signal);
      const settled = vi.fn();
      void input.then(settled, settled);
      // The durable reader has already advanced while reserve refresh still owns setup.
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
      finishRefresh.resolve();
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
      finishRefresh.resolve();
      await Promise.allSettled([dispatch, input]);
    }
  },
);
