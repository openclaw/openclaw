import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { NodeHostWorkerBridgeClient } from "./worker-support.js";

describe("private native desktop bridge", () => {
  it("keeps captures and close on the parent execution without exposing a Gateway RPC", async () => {
    const write = vi.fn();
    const client = new NodeHostWorkerBridgeClient(write);
    client.setConnection(7, true);
    const abort = new AbortController();
    const desktop = await client.withConnection(7, () =>
      client.openNativeDesktop("stream-1", abort.signal),
    );
    const capture = desktop.snapshot(abort.signal);
    const captureCall = write.mock.calls[0];
    assert(captureCall);
    const frame = captureCall[0];
    expect(frame).toMatchObject({
      type: "native-desktop",
      generation: 7,
      parentInvokeId: "stream-1",
      command: "screen.snapshot",
      timeoutMs: 30_000,
    });
    expect(frame.params.executionId).toBe(frame.executionId);
    expect(frame.params).toMatchObject({ maxWidth: 1600, quality: 0.72, format: "jpeg" });
    client.handleResponse({
      type: "native-desktop-response",
      generation: 7,
      id: frame.id,
      ok: true,
      result: { format: "jpeg", base64: "aGVsbG8=", width: 10, height: 20 },
    });
    await expect(capture).resolves.toMatchObject({ width: 10, height: 20, referenceWidth: 1600 });
    const close = desktop.close("viewer closed");
    const closeCall = write.mock.calls[1];
    assert(closeCall);
    const closing = closeCall[0];
    expect(closing).toMatchObject({
      command: "close",
      executionId: frame.executionId,
      parentInvokeId: "stream-1",
    });
    client.handleResponse({
      type: "native-desktop-response",
      generation: 7,
      id: closing.id,
      ok: true,
      result: {},
    });
    await close;
    await desktop.close("again");
    await expect(desktop.snapshot(abort.signal)).rejects.toThrow("session is closed");
    expect(write).toHaveBeenCalledTimes(2);
    client.close();
  });

  it("uses the configured deadline for capture, input and close, including cancellation", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
      clearRuntimeConfigSnapshot();
    });
    const write = vi.fn();
    const client = new NodeHostWorkerBridgeClient(write);
    client.setConnection(1, true);
    const signal = new AbortController().signal;
    const desktop = await client.openNativeDesktop("viewer", signal);
    for (const [command, timeoutMs, run] of [
      ["screen.snapshot", 45_000, () => desktop.snapshot(signal)],
      ["computer.act", 250, () => desktop.act({ action: "left_click", x: 1, y: 2 }, signal)],
      ["close", 500, () => desktop.close("done")],
    ] as const) {
      setRuntimeConfigSnapshot({ timeouts: { "desktop.native-operation": timeoutMs } });
      const pending = run();
      const request = write.mock.calls.at(-1)?.[0];
      expect(request).toMatchObject({ type: "native-desktop", command, timeoutMs });
      const failed = expect(pending).rejects.toThrow("native desktop request timed out");
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(write.mock.calls.at(-1)?.[0]).toBe(request);
      await vi.advanceTimersByTimeAsync(1);
      await failed;
      expect(write.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "native-desktop-cancel",
        id: request.id,
      });
    }
    client.close();
  });

  it("closes only dispatched native work, including an in-flight first capture", async () => {
    const write = vi.fn();
    const client = new NodeHostWorkerBridgeClient(write);
    client.setConnection(1, true);
    const signal = new AbortController().signal;
    const unused = await client.openNativeDesktop("viewer", signal);
    await expect(unused.snapshot(AbortSignal.abort(new Error("skipped")))).rejects.toThrow(
      "skipped",
    );
    const release = unused.close("attach failed");
    expect(write).not.toHaveBeenCalled();
    await release;
    const desktop = await client.openNativeDesktop("viewer", signal);
    const capture = desktop.snapshot(signal);
    const closing = desktop.close("viewer left");
    const [first, second] = write.mock.calls;
    assert(first && second);
    expect(second[0]).toMatchObject({ command: "close", executionId: first[0].executionId });
    client.handleResponse({
      type: "native-desktop-response",
      generation: 1,
      id: second[0].id,
      ok: true,
      result: {},
    });
    await closing;
    client.handleResponse({
      type: "native-desktop-response",
      generation: 1,
      id: first[0].id,
      ok: false,
      error: { code: "UNAVAILABLE", message: "retired" },
    });
    await expect(capture).rejects.toThrow("retired");
    client.close();
  });

  it("borrows one registered consumer per native parent and releases it even after route loss", async () => {
    const write = vi.fn();
    const consumer = {
      snapshot: vi.fn(async () => {
        client.cancelDesktopConsumerInvoke("capture");
        return {
          format: "jpeg" as const,
          base64: "eA==",
          width: 1280,
          height: 720,
          referenceWidth: 1600,
        };
      }),
      act: vi.fn(async () => {
        client.cancelDesktopConsumerInvoke("input");
        return { ok: true };
      }),
      close: vi.fn(async () => {}),
    };
    const open = vi.fn(async () => consumer);
    const client: NodeHostWorkerBridgeClient = new NodeHostWorkerBridgeClient(write, open);
    client.setConnection(1, true);
    const desktop = await client.openNativeDesktop("viewer", new AbortController().signal);
    await client.handleDesktopConsumer({
      type: "desktop-consumer",
      generation: 1,
      parentInvokeId: "missing",
      request: { id: "orphan", nodeId: "test-node", command: "screen.snapshot" },
    });
    expect(open).not.toHaveBeenCalled();
    await client.handleDesktopConsumer({
      type: "desktop-consumer",
      generation: 1,
      parentInvokeId: "viewer",
      request: { id: "capture", nodeId: "test-node", command: "screen.snapshot" },
    });
    await client.handleDesktopConsumer({
      type: "desktop-consumer",
      generation: 1,
      parentInvokeId: "viewer",
      request: {
        id: "input",
        nodeId: "test-node",
        command: "computer.act",
        paramsJSON: JSON.stringify({ action: "left_click", x: 10, y: 20 }),
      },
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(consumer.snapshot).toHaveBeenCalledTimes(1);
    expect(consumer.act).toHaveBeenCalledTimes(1);
    expect(write.mock.calls.at(-2)?.[0].result).toEqual({
      id: "capture",
      ok: false,
      error: expect.objectContaining({ code: "UNAVAILABLE" }),
    });
    expect(write.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "invoke-result",
      result: { id: "input", ok: true, payloadJSON: JSON.stringify({ ok: true }) },
    });
    client.setConnection(2, false);
    await desktop.close("parent gone");
    expect(consumer.close).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("cancels pending capture and refuses replacement-route reuse", async () => {
    const write = vi.fn();
    const client = new NodeHostWorkerBridgeClient(write);
    client.setConnection(1, true);
    const abort = new AbortController();
    const desktop = await client.openNativeDesktop("stream", abort.signal);
    const capture = desktop.snapshot(abort.signal);
    const rejected = expect(capture).rejects.toThrow("capture cancelled");
    abort.abort(new Error("capture cancelled"));
    await rejected;
    client.setConnection(2, true);
    const freshSignal = new AbortController().signal;
    await expect(desktop.snapshot(freshSignal)).rejects.toThrow("capture cancelled");
    await expect(desktop.close("route replaced")).rejects.toThrow("route is closed");
    expect(write).toHaveBeenCalledTimes(2);
    const cancellationCall = write.mock.calls[1];
    assert(cancellationCall);
    expect(cancellationCall[0]).toMatchObject({
      type: "native-desktop-cancel",
      parentInvokeId: "stream",
    });
    client.close();
  });
});
