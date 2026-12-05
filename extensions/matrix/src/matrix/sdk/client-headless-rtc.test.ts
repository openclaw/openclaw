import { EventEmitter } from "node:events";
import { ClientEvent, type MatrixClient as MatrixJsClient } from "matrix-js-sdk/lib/matrix.js";
import { describe, expect, it, vi } from "vitest";
import { disableHeadlessMatrixRtc, type HeadlessMatrixRtcControl } from "./client-headless-rtc.js";

describe("disableHeadlessMatrixRtc", () => {
  it("detaches startMatrixRTC sync listener, neutralizes future calls, and stops active RTC", () => {
    const emitter = new EventEmitter();
    const startMatrixRTC = vi.fn();
    const stop = vi.fn();
    emitter.on(ClientEvent.Sync, startMatrixRTC);
    const client = Object.assign(emitter, {
      startMatrixRTC,
      matrixRTC: { stop },
    }) as unknown as MatrixJsClient & HeadlessMatrixRtcControl;

    disableHeadlessMatrixRtc(client);

    expect(emitter.listenerCount(ClientEvent.Sync)).toBe(0);
    expect(stop).toHaveBeenCalledTimes(1);
    client.startMatrixRTC?.();
    expect(startMatrixRTC).not.toHaveBeenCalled();
  });
});
