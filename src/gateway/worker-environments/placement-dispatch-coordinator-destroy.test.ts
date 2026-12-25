import { expect, it } from "vitest";
import { createReadBarrier } from "../../infra/sqlite-readonly.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { coordinateWorkerPlacementDispatch } from "./placement-dispatch-coordinator.js";
import {
  ACTIVE_PLACEMENT,
  createCoordinatorTestService,
  PROVISIONING_PLACEMENT,
  REQUEST,
} from "./placement-dispatch-coordinator.test-support.js";
import { createDispatchEnvironmentFixtures } from "./placement-dispatch-test-fixtures.js";

it.each(["in-flight", "success", "failure", "discovery failure"] as const)(
  "holds forced-destroy admission while unrelated sessions proceed: %s",
  async (scenario) => {
    const blocked = createReadBarrier();
    const failure = new Error(scenario);
    const inFlight = scenario === "in-flight";
    const dispatched: string[] = [];
    let finished = false;
    let destroyed = false;
    const coordinated = coordinateWorkerPlacementDispatch(
      createCoordinatorTestService({
        dispatch: async (request, report) => {
          if (scenario === "discovery failure") {
            throw new Error("Unexpected placement fixture operation");
          }
          dispatched.push(request.sessionId);
          if (inFlight && request.sessionId === REQUEST.sessionId) {
            report?.({ ...PROVISIONING_PLACEMENT, ...request });
            await blocked.hold(undefined);
            finished = true;
          }
          return { ...ACTIVE_PLACEMENT, ...request };
        },
        readEnvironmentSessionIds: async () => {
          if (scenario === "discovery failure") {
            throw failure;
          }
          return inFlight ? [] : [REQUEST.sessionId];
        },
        forceDestroyEnvironment: async () => {
          destroyed = true;
          if (inFlight) {
            expect(finished).toBe(true);
          } else {
            await blocked.hold(undefined);
            if (scenario === "failure") {
              throw failure;
            }
          }
          return createDispatchEnvironmentFixtures().destroyedEnvironment(2);
        },
      }),
      (_request, run) => run(),
    );
    const environmentId = inFlight ? PROVISIONING_PLACEMENT.environmentId : "worker-shared";
    if (scenario === "discovery failure") {
      await expect(coordinated.forceDestroyEnvironment(environmentId)).rejects.toBe(failure);
      expect(destroyed).toBe(false);
      return;
    }
    const destroy = () =>
      coordinated.forceDestroyEnvironment(environmentId).catch((error: unknown) => error);
    const first = inFlight ? coordinated.dispatch(REQUEST) : destroy();
    await blocked.entered.promise;
    const second = inFlight ? destroy() : coordinated.dispatch(REQUEST);
    try {
      await coordinated.dispatch({ ...REQUEST, sessionId: "unrelated" });
      if (!inFlight) {
        expect(dispatched).toEqual(["unrelated"]);
      }
    } finally {
      blocked.resume.resolve();
      await Promise.all([first, second]);
    }
    if (!inFlight) {
      expect(dispatched).toEqual(["unrelated", REQUEST.sessionId]);
    }
    const result = await (inFlight ? second : first);
    if (scenario === "failure") {
      expect(result).toBe(failure);
    } else {
      expect(result).toMatchObject({ state: "destroyed" });
    }
  },
);

it("ends an interrupted copy before an authorized force-destroy and leaves it alone otherwise", async () => {
  const waiting = createDeferredCore();
  let setupSignal: AbortSignal | undefined;
  const events: string[] = [];
  const coordinated = coordinateWorkerPlacementDispatch(
    createCoordinatorTestService({
      dispatch: async (_request, report, _authorize, signal) => {
        report?.({
          ...PROVISIONING_PLACEMENT,
          ...REQUEST,
          state: "syncing",
          workerBundleHash: "bundle",
        });
        setupSignal = signal;
        const aborted = createDeferredCore();
        signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        waiting.resolve();
        await aborted.promise;
        events.push("setup ended");
        throw signal?.reason;
      },
      forceDestroyEnvironment: async () => {
        events.push("destroyed");
        return createDispatchEnvironmentFixtures().destroyedEnvironment(2);
      },
    }),
    (_request, run, _authorize, signal) => run(signal),
  );
  const setup = coordinated.dispatch(REQUEST).catch((error: unknown) => error);
  await waiting.promise;
  const refusal = new Error("access was removed");
  await expect(
    coordinated.forceDestroyEnvironment(PROVISIONING_PLACEMENT.environmentId, undefined, () => {
      throw refusal;
    }),
  ).rejects.toBe(refusal);
  expect(setupSignal?.aborted).toBe(false);
  expect(events).toEqual([]);

  await coordinated.forceDestroyEnvironment(PROVISIONING_PLACEMENT.environmentId);
  expect(events).toEqual(["setup ended", "destroyed"]);
  await expect(setup).resolves.toMatchObject({
    message: expect.stringContaining("its environment was removed"),
  });
});

it.each([true, false])(
  "handles a force-destroy queued before the copy starts (authorized=%s)",
  async (authorized) => {
    const provisioning = createDeferredCore();
    const startCopy = createDeferredCore();
    const finishCopy = createDeferredCore();
    let aborted: boolean | undefined;
    const coordinated = coordinateWorkerPlacementDispatch(
      createCoordinatorTestService({
        dispatch: async (_request, report, _authorize, signal) => {
          report?.({ ...PROVISIONING_PLACEMENT, ...REQUEST });
          provisioning.resolve();
          await startCopy.promise;
          report?.({
            ...PROVISIONING_PLACEMENT,
            ...REQUEST,
            state: "syncing",
            workerBundleHash: "bundle",
          });
          aborted = signal?.aborted;
          signal?.throwIfAborted();
          await finishCopy.promise;
          return { ...ACTIVE_PLACEMENT, ...REQUEST };
        },
        readEnvironmentSessionIds: async () => [REQUEST.sessionId],
        forceDestroyEnvironment: async (_environmentId, _onCleanupError, authorize) => {
          authorize?.();
          return createDispatchEnvironmentFixtures().destroyedEnvironment(2);
        },
      }),
      (_request, run, _authorize, signal) => run(signal),
    );
    const setup = coordinated.dispatch(REQUEST).catch((error: unknown) => error);
    await provisioning.promise;
    const refusal = new Error("access was removed");
    const queued = createDeferredCore();
    const destroying = coordinated
      .forceDestroyEnvironment(PROVISIONING_PLACEMENT.environmentId, undefined, () => {
        if (!authorized) {
          throw refusal;
        }
      })
      .catch((error: unknown) => error);
    setImmediate(() => queued.resolve());
    await queued.promise;
    startCopy.resolve();
    const result = await destroying;
    finishCopy.resolve();
    await expect(setup).resolves.toMatchObject(
      authorized
        ? { message: expect.stringContaining("its environment was removed") }
        : { state: "active" },
    );
    expect(aborted).toBe(authorized);
    if (authorized) {
      expect(result).toMatchObject({ state: "destroyed" });
    } else {
      expect(result).toBe(refusal);
    }
  },
);
