import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signalCheck, streamSignalEvents } from "./client-adapter.js";
import * as containerClient from "./client-container.js";
import * as nativeClient from "./client.js";

const nativeCheck = vi.fn<typeof nativeClient.signalCheck>();
const nativeStream = vi.fn<typeof nativeClient.streamSignalEvents>();
const containerCheck = vi.fn<typeof containerClient.containerCheck>();
const containerStream = vi.fn<typeof containerClient.streamContainerEvents>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(nativeClient, "signalCheck").mockImplementation(nativeCheck);
  vi.spyOn(nativeClient, "streamSignalEvents").mockImplementation(nativeStream);
  vi.spyOn(containerClient, "containerCheck").mockImplementation(containerCheck);
  vi.spyOn(containerClient, "streamContainerEvents").mockImplementation(containerStream);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signalCheck", () => {
  it.each([
    ["external-native", { ok: true, status: 200 }],
    [
      "container",
      {
        ok: false,
        status: 200,
        error: "Signal container receive endpoint did not upgrade to WebSocket (HTTP 200)",
      },
    ],
  ] as const)("probes only the configured %s endpoint", async (transportKind, result) => {
    const container = transportKind === "container";
    const [selected, unused] = container
      ? [containerCheck, nativeCheck]
      : [nativeCheck, containerCheck];
    selected.mockResolvedValue(result);
    const baseUrl = `http://${container ? "container" : "native"}:8080`;
    const account = "+15550001111";
    await expect(signalCheck(baseUrl, 5_000, { transportKind, account })).resolves.toEqual(result);
    expect(selected).toHaveBeenCalledWith(baseUrl, 5_000, ...(container ? [account] : []));
    expect(unused).not.toHaveBeenCalled();
  });
});

describe("streamSignalEvents", () => {
  it.each(["managed-native", "container"] as const)(
    "streams and converts %s events",
    async (transportKind) => {
      const container = transportKind === "container";
      const payload = { envelope: { sourceNumber: "+15555550124" } };
      const data = container ? JSON.stringify(payload) : "native";
      if (container) {
        containerStream.mockImplementation(async (params) => {
          params.onEvent(payload);
        });
      } else {
        nativeStream.mockImplementation(async (params) => {
          params.onEvent({ event: "receive", data: "native" });
        });
      }
      const onEvent = vi.fn();
      const params = {
        baseUrl: "http://localhost:8080",
        account: "+15555550123",
        timeoutMs: container ? undefined : 0,
        onStreamOpen: vi.fn(),
      };
      await streamSignalEvents({ ...params, transportKind, onEvent });
      const [selected, unused] = container
        ? [containerStream, nativeStream]
        : [nativeStream, containerStream];
      expect(selected).toHaveBeenCalledWith(expect.objectContaining(params));
      if (!container) {
        expect(nativeStream.mock.calls[0]?.[0].onEvent).toBe(onEvent);
      }
      expect(onEvent).toHaveBeenCalledWith({
        event: "receive",
        data,
      });
      expect(unused).not.toHaveBeenCalled();
    },
  );
});
