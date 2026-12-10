import { expect, it, vi } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/frame-guards.js";
import { createDeferred } from "../../test/helpers/promise.js";
import type { callGateway as CallGateway, formatGatewayTransportErrorJson } from "./call.js";
import type { GatewayClientOptions, GatewayClientRequestOptions } from "./client.js";
import { GATEWAY_EVENTS } from "./events.js";
import { isGatewayTransportError } from "./transport-error.js";

// Reuse the call owner fixture without growing its oversized test file or duplicating mocks.
export function registerGatewayCallDeadlineTests(
  makeHello: () => HelloOk,
  setup: () => {
    call: typeof CallGateway;
    formatError: typeof formatGatewayTransportErrorJson;
    setRequest: (
      request: (
        method: string,
        params: unknown,
        opts?: GatewayClientRequestOptions,
      ) => Promise<unknown>,
    ) => void;
    setStop: (stop: () => Promise<void>) => void;
    startCalls: () => number;
    client: () => GatewayClientOptions | null;
  },
): void {
  it.each(["legacy", "streaming", "stalled"] as const)(
    "waits only for accepted inference with output on this request: %s",
    async (mode) => {
      vi.useFakeTimers();
      const harness = setup();
      const final = createDeferred<string>();
      harness.setRequest(async (_method, _params, options) => {
        options?.onSent?.("inference");
        options?.onAccepted?.({ status: "accepted" });
        return await final.promise;
      });
      const outcome = harness
        .call({
          method: "agent",
          params: { modelRun: true },
          expectFinal: true,
          caps: ["model-run-output"],
          timeoutMs: 120_000,
        })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(harness.startCalls()).toBe(1));
      await vi.advanceTimersByTimeAsync(100_000);
      const client = harness.client();
      const hello = makeHello();
      client?.onHelloOk?.({
        ...hello,
        features: { ...hello.features, events: mode === "legacy" ? [] : GATEWAY_EVENTS },
      });
      const event = (name: string, requestId: string) =>
        client?.onEvent?.({ type: "event", event: name, payload: { requestId } });
      await vi.advanceTimersByTimeAsync(21_000);
      if (mode === "legacy") {
        await expect(outcome).resolves.toMatchObject({ kind: "timeout", timeoutMs: 120_000 });
        return;
      }
      event("model-run-output", "inference");
      await vi.advanceTimersByTimeAsync(119_999);
      event("tick", "inference");
      event("model-run-output", "another-request");
      if (mode === "streaming") {
        final.resolve("model reply");
        await expect(outcome).resolves.toBe("model reply");
      } else {
        await vi.advanceTimersByTimeAsync(1);
        await expect(outcome).resolves.toMatchObject({ kind: "timeout", timeoutMs: 120_000 });
      }
    },
  );

  it.each(["silent", "delayed-hello"] as const)(
    "preserves the original deadline, cleanup, and timeout details (%s)",
    async (mode) => {
      const harness = setup();
      const request = vi.fn(() => createDeferred<unknown>().promise);
      harness.setRequest(request);
      const teardown = createDeferred();
      const stop = vi.fn(() => teardown.promise);
      harness.setStop(stop);
      const controller = new AbortController();
      let settled = false;
      vi.useFakeTimers();
      const result = harness
        .call({ method: "health", timeoutMs: 5, signal: controller.signal })
        .catch((error: unknown) => {
          settled = true;
          return error;
        });
      await vi.advanceTimersByTimeAsync(4);
      expect(harness.startCalls()).toBe(1);
      expect(stop).not.toHaveBeenCalled();
      if (mode === "delayed-hello") {
        harness.client()?.onHelloOk?.(makeHello());
      }
      const dispatched = mode !== "silent";
      expect(request).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      await vi.advanceTimersByTimeAsync(1);
      // Hello must not renew the budget. Deadline failure joins teardown before settling.
      expect(stop).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      controller.abort();
      harness.client()?.onHelloOk?.(makeHello());
      expect(request).toHaveBeenCalledTimes(dispatched ? 1 : 0);
      expect(stop).toHaveBeenCalledOnce();
      teardown.resolve();
      const error = await result;
      if (!isGatewayTransportError(error)) {
        throw new Error("Expected a Gateway timeout");
      }
      expect(error).toMatchObject({
        name: "GatewayTransportError",
        kind: "timeout",
        timeoutMs: 5,
      });
      expect(error.message).toContain("gateway timeout after 5ms");
      expect(error.message).toContain("Gateway target: ws://127.0.0.1:18789");
      expect(error.message).toContain("Source: local loopback");
      expect(error.message).toContain("Bind: loopback");
      expect(error.message.includes("outcome is unknown")).toBe(dispatched);
      expect(error.message.includes("Verify the current state")).toBe(dispatched);
      expect(harness.formatError(error)?.error.message).toBe("gateway timeout after 5ms");
    },
  );
}
