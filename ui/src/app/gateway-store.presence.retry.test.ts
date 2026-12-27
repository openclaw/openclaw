import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { createGatewayPresenceObserver } from "./gateway-store.presence.ts";

it.each(["retry", "changed hello", "denied", "pushed reset", "later hold"] as const)(
  "recovers the deferred presence subscription only on its owning hello: %s",
  async (mode) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = createDeferred<boolean>();
    const later = createDeferred<boolean>();
    let pending: Promise<boolean> | undefined = first.promise;
    const reset = {
      reset: true as const,
      version: 3,
      keys: ["guest"],
      presence: [{ ts: 1, host: "Guest" }],
    };
    const requestSnapshot = vi
      .fn(async () => reset)
      .mockRejectedValueOnce(
        new GatewayRequestError({
          code: mode === "denied" ? "FORBIDDEN" : "UNAVAILABLE",
          retryable: mode !== "denied",
        }),
      );
    const publish = vi.fn();
    const onError = vi.fn();
    const options = { requestSnapshot, publish, onError, pendingReply: () => pending };
    const presence = createGatewayPresenceObserver(options);
    onTestFinished(() => presence.synchronize(null));
    presence.synchronize({});
    presence.deferUntil(first.promise);
    expect(requestSnapshot).not.toHaveBeenCalled();
    pending = undefined;
    first.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(requestSnapshot).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
    if (mode === "changed hello") {
      presence.synchronize({});
    }
    if (mode === "pushed reset") {
      presence.receive({ type: "event", event: "presence", payload: reset });
    }
    if (mode === "later hold") {
      pending = later.promise;
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(requestSnapshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    if (mode === "later hold") {
      expect(requestSnapshot).toHaveBeenCalledOnce();
      pending = undefined;
      later.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
    }
    const recovered = mode === "retry" || mode === "later hold";
    expect(requestSnapshot).toHaveBeenCalledTimes(recovered ? 2 : 1);
    expect(publish).toHaveBeenCalledTimes(recovered ? 1 : 0);
    expect(presence.read()).toEqual(
      recovered || mode === "pushed reset" ? reset.presence : undefined,
    );
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requestSnapshot).toHaveBeenCalledTimes(recovered ? 2 : 1);
  },
);
