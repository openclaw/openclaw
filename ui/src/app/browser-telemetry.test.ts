/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_TELEMETRY_EXPORT_METHOD,
  startBrowserTelemetryWhenEnabled,
} from "./browser-telemetry.ts";
import type { ApplicationGateway, ApplicationGatewaySnapshot } from "./gateway.ts";

const stopTelemetry = vi.hoisted(() => vi.fn());
const startBrowserTelemetry = vi.hoisted(() => vi.fn(() => stopTelemetry));
// mock-isolation: Exercise lazy telemetry admission without importing or starting the Faro SDK.
vi.mock("./browser-telemetry.runtime.ts", () => ({ startBrowserTelemetry }));

afterEach(() => vi.clearAllMocks());

const WRITE_SCOPES = ["operator.read", "operator.write"];

function fakeGateway(methods: string[], scopes = WRITE_SCOPES) {
  const listeners = new Set<(snapshot: ApplicationGatewaySnapshot) => void>();
  const gateway = {
    connectionRevision: 0,
    snapshot: { phase: "connecting", hello: null } as unknown as ApplicationGatewaySnapshot,
    subscribe: (listener: (snapshot: ApplicationGatewaySnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const notify = () => {
    for (const listener of listeners) {
      listener(gateway.snapshot);
    }
  };
  return {
    gateway: gateway as unknown as ApplicationGateway,
    listenerCount: () => listeners.size,
    connect: (grantedScopes = scopes, servedMethods = methods) => {
      gateway.snapshot = {
        phase: "connected",
        client: {},
        hello: {
          features: { methods: servedMethods },
          auth: { role: "operator", scopes: grantedScopes },
        },
      } as unknown as ApplicationGatewaySnapshot;
      notify();
    },
    switchConnection: () => {
      gateway.connectionRevision += 1;
      notify();
    },
  };
}

function fakeConfig(browserTelemetry: { sampleRate: number } | null) {
  return {
    current: { browserTelemetry, serverVersion: "2026.12.18" },
    subscribe: () => () => {},
  } as unknown as Parameters<typeof startBrowserTelemetryWhenEnabled>[1];
}

describe("startBrowserTelemetryWhenEnabled", () => {
  it.each([
    ["the Gateway does not opt in", null, [BROWSER_TELEMETRY_EXPORT_METHOD], WRITE_SCOPES, true],
    ["the relay method is not served", { sampleRate: 1 }, ["sessions.list"], WRITE_SCOPES, true],
    [
      "the client cannot submit telemetry",
      { sampleRate: 1 },
      [BROWSER_TELEMETRY_EXPORT_METHOD],
      ["operator.read"],
      true,
    ],
    [
      "the client is connected to another Gateway",
      { sampleRate: 1 },
      [BROWSER_TELEMETRY_EXPORT_METHOD],
      WRITE_SCOPES,
      false,
    ],
  ])("never loads Faro when %s", async (_case, telemetry, methods, scopes, documentGateway) => {
    const { gateway, connect } = fakeGateway(methods, scopes);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig(telemetry),
      "",
      () => documentGateway,
    );
    connect();
    await vi.dynamicImportSettled();
    expect(startBrowserTelemetry).not.toHaveBeenCalled();
    stop();
  });

  it("loads once after hello advertises the relay for an opted-in Gateway", async () => {
    const { gateway, connect } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 0.25 }),
      "/ui",
      () => true,
    );
    expect(startBrowserTelemetry).not.toHaveBeenCalled();
    connect();
    connect();
    await vi.dynamicImportSettled();
    expect(startBrowserTelemetry).toHaveBeenCalledTimes(1);
    expect(startBrowserTelemetry).toHaveBeenCalledWith({
      gateway,
      basePath: "/ui",
      sampleRate: 0.25,
      appVersion: "2026.12.18",
      onTracingOff: expect.any(Function),
    });
    stop();
    await vi.dynamicImportSettled();
    expect(stopTelemetry).toHaveBeenCalledTimes(1);
  });

  it("releases subscriptions when the optional tracing runtime fails to start", async () => {
    const { gateway, connect, listenerCount } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const failure = new Error("Tracing unavailable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    startBrowserTelemetry.mockImplementationOnce(() => {
      throw failure;
    });
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 1 }),
      "",
      () => true,
    );
    try {
      connect();
      await vi.dynamicImportSettled();
      expect(listenerCount()).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("tracing"), failure);
      connect();
      expect(startBrowserTelemetry).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      stop();
    }
  });

  it("does not start tracing if the connection changes while the runtime loads", async () => {
    const { gateway, connect, switchConnection } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 1 }),
      "",
      () => true,
    );
    connect();
    switchConnection();
    await vi.dynamicImportSettled();
    expect(startBrowserTelemetry).not.toHaveBeenCalled();
    stop();
  });

  it("stops for good when the connection switches Gateway or credentials", async () => {
    const { gateway, connect, switchConnection } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 1 }),
      "",
      () => true,
    );
    connect();
    await vi.dynamicImportSettled();
    switchConnection();
    await vi.dynamicImportSettled();
    expect(stopTelemetry).toHaveBeenCalledTimes(1);
    connect();
    await vi.dynamicImportSettled();
    expect(startBrowserTelemetry).toHaveBeenCalledTimes(1);
    stop();
    expect(stopTelemetry).toHaveBeenCalledTimes(1);
  });

  it("stops when a reconnect no longer allows submitting telemetry", async () => {
    const { gateway, connect } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 1 }),
      "",
      () => true,
    );
    connect();
    await vi.dynamicImportSettled();
    connect(["operator.read"]);
    await vi.dynamicImportSettled();
    expect(stopTelemetry).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keeps tracing when a restarted Gateway advertises the relay after hello", async () => {
    const { gateway, connect } = fakeGateway([BROWSER_TELEMETRY_EXPORT_METHOD]);
    const stop = startBrowserTelemetryWhenEnabled(
      gateway,
      fakeConfig({ sampleRate: 1 }),
      "",
      () => true,
    );
    connect();
    await vi.dynamicImportSettled();
    connect(WRITE_SCOPES, ["sessions.list"]);
    connect();
    await vi.dynamicImportSettled();
    expect(stopTelemetry).not.toHaveBeenCalled();
    stop();
  });
});
