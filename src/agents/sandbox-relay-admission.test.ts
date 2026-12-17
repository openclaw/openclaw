import { describe, expect, it, vi } from "vitest";
import { createRelayAdmission } from "./sandbox-relay-admission.js";

function message(data: Record<string, unknown>) {
  return { data: { jsonrpc: "2.0", ...data }, abort: vi.fn(), forward: vi.fn() };
}

describe("sandbox relay admission", () => {
  it("forwards once and ignores stale acknowledgments after discard or render replacement", () => {
    const queue = createRelayAdmission(vi.fn(), vi.fn());
    const sent = message({ id: 1, method: "ping" });
    const failed = message({ id: 2, method: "ping" });
    const old = message({ id: 3, method: "ping" });
    queue.enqueue(1, sent);
    queue.enqueue(2, failed);
    queue.enqueue(3, old);
    queue.acknowledge(1);
    queue.discard(2);
    queue.clear();
    for (const id of [1, 2, 3]) {
      queue.acknowledge(id);
    }
    expect(sent.forward).toHaveBeenCalledTimes(1);
    expect(sent.abort).not.toHaveBeenCalled();
    for (const dropped of [failed, old]) {
      expect(dropped.abort).toHaveBeenCalledTimes(1);
      expect(dropped.forward).not.toHaveBeenCalled();
    }
  });
  it.each([
    { method: "notifications/cancelled" },
    { method: "ui/notifications/request-teardown" },
    { id: "host", result: {} },
  ])("makes room for %j and settles displaced work", (data) => {
    const busy = vi.fn();
    const queue = createRelayAdmission(busy, vi.fn(), 1);
    const request = message({ id: 0, method: "ping" });
    const priority = message(data);
    queue.enqueue(1, request);
    expect(queue.enqueue(2, priority)).toBe(true);
    expect(busy).toHaveBeenCalledWith(0);
    expect(request.abort).toHaveBeenCalledOnce();
    queue.acknowledge(1);
    queue.acknowledge(2);
    expect(request.forward).not.toHaveBeenCalled();
    expect(priority.forward).toHaveBeenCalledOnce();
  });
  it("rejects new requests but retires visibly when no request can yield to teardown", () => {
    const busy = vi.fn(),
      overload = vi.fn();
    const queue = createRelayAdmission(busy, overload, 1);
    queue.enqueue(1, message({ id: 1, result: {} }));
    expect(queue.enqueue(2, message({ id: "new", method: "ping" }))).toBe(false);
    expect(busy).toHaveBeenCalledWith("new");
    expect(overload).not.toHaveBeenCalled();
    const teardown = message({ method: "ui/notifications/request-teardown" });
    expect(queue.enqueue(3, teardown)).toBe(false);
    expect(teardown.abort).toHaveBeenCalledOnce();
    expect(overload).toHaveBeenCalledOnce();
  });
});
