import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { Deferred } from "../shared/deferred.js";
import { dispatchGatewayRequestInProcessRaw } from "./server-in-process-dispatch.js";
import type * as GatewayMethods from "./server-methods.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";

const handleGatewayRequest = vi.hoisted(() => vi.fn());
vi.mock("./server-methods.js", async (importOriginal) => ({
  ...(await importOriginal<typeof GatewayMethods>()),
  handleGatewayRequest,
}));

describe("dispatchGatewayRequestInProcessRaw deadline clock", () => {
  let perfSpy: ReturnType<typeof vi.spyOn>;
  let dateSpy: ReturnType<typeof vi.spyOn>;
  let monotonicMs: number;
  let wallMs: number;
  const heldGates: Deferred[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    monotonicMs = 0;
    wallMs = 1_000_000;
    perfSpy = vi.spyOn(performance, "now").mockImplementation(() => monotonicMs);
    dateSpy = vi.spyOn(Date, "now").mockImplementation(() => wallMs);
  });

  afterEach(() => {
    for (const gate of heldGates.splice(0)) {
      gate.resolve();
    }
    perfSpy.mockRestore();
    dateSpy.mockRestore();
    vi.useRealTimers();
    handleGatewayRequest.mockReset();
  });

  it.each([-10_000, 10_000])(
    "preserves the elapsed budget after a %i ms wall-clock step",
    async (step) => {
      const entered = createDeferredCore();
      const handlerDone = createDeferredCore();
      heldGates.push(handlerDone);
      handleGatewayRequest.mockImplementation(async (options: GatewayRequestOptions) => {
        wallMs += step;
        entered.resolve();
        await handlerDone.promise;
        options.respond(true, { status: "ok" });
      });

      let timedOut = false;
      const dispatchPromise = dispatchGatewayRequestInProcessRaw(
        "test.method",
        {},
        {
          client: null,
          context: { trackExecution: trackAsyncWork } as GatewayRequestContext,
          timeoutMs: 2_000,
        },
      );
      void dispatchPromise.catch(() => {
        timedOut = true;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(0);
      monotonicMs += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(timedOut).toBe(false);
      monotonicMs += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(timedOut).toBe(true);
      await expect(dispatchPromise).rejects.toThrow("gateway request timeout for test.method");
    },
  );
  it.each([false, true])(
    "shares the accepted/final deadline and settles handler failure (%s)",
    async (fails) => {
      const entered = createDeferredCore();
      const accepted = vi.fn();
      const failure = new Error("handler failed after accepted");
      handleGatewayRequest.mockImplementation(async (options: GatewayRequestOptions) => {
        entered.resolve();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 7);
        });
        options.respond(true, { status: "accepted" });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, fails ? 1 : 6);
        });
        if (fails) {
          throw failure;
        }
        options.respond(true, { status: "ok" });
      });
      const request = dispatchGatewayRequestInProcessRaw(
        "test.method",
        {},
        {
          client: null,
          context: { trackExecution: trackAsyncWork } as GatewayRequestContext,
          expectFinal: true,
          onAccepted: accepted,
          timeoutMs: 10,
        },
      );
      const result = request.catch((error: unknown) => error);
      await entered.promise;
      monotonicMs = 7;
      await vi.advanceTimersByTimeAsync(7);
      expect(accepted).toHaveBeenCalledOnce();
      monotonicMs = 10;
      await vi.advanceTimersByTimeAsync(3);
      const atDeadline = await Promise.race([result, Promise.resolve("pending")]);
      monotonicMs = 13;
      await vi.advanceTimersByTimeAsync(3);
      expect(vi.getTimerCount()).toBe(0);
      if (fails) {
        expect(atDeadline).toBe(failure);
      } else {
        expect(atDeadline).toMatchObject({ message: "gateway request timeout for test.method" });
      }
    },
  );
});
