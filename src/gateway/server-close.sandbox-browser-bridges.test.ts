import "../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BROWSER_BRIDGES } from "../agents/sandbox/browser-bridges.js";
import {
  startBrowserBridgeServer,
  stopBrowserBridgeServer,
  type BrowserBridge,
} from "../plugin-sdk/browser-bridge.js";
import type { ResolvedBrowserConfig } from "../plugin-sdk/browser-types.js";
import { completeGatewayClose, prepareGatewayClose } from "./server-close.js";
import { createGatewayMetadataCloseFixture } from "./server-close.metadata.test-support.js";
import {
  createGatewayCloseTestDepsFactory,
  createGatewayCloseTestHandlerFactory,
} from "./server-close.test-support.js";

function createTestResolvedBrowserConfig(): ResolvedBrowserConfig {
  return {
    enabled: true,
    evaluateEnabled: false,
    controlPort: 0,
    cdpPortRangeStart: 18_800,
    cdpPortRangeEnd: 18_899,
    cdpProtocol: "http",
    cdpHost: "127.0.0.1",
    cdpIsLoopback: true,
    remoteCdpTimeoutMs: 1_500,
    remoteCdpHandshakeTimeoutMs: 3_000,
    localLaunchTimeoutMs: 15_000,
    localCdpReadyTimeoutMs: 8_000,
    actionTimeoutMs: 10_000,
    color: "#FF4500",
    headless: true,
    noSandbox: false,
    attachOnly: true,
    ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    defaultProfile: "openclaw",
    profiles: {
      openclaw: {
        cdpPort: 1,
        color: "#FF4500",
        attachOnly: true,
      },
    },
    extraArgs: [],
    tabCleanup: { enabled: false, idleMinutes: 120, maxTabsPerSession: 8, sweepMinutes: 5 },
  };
}

function enableBundledBrowserPlugin(
  fixture: Awaited<ReturnType<typeof createGatewayMetadataCloseFixture>>,
) {
  fixture.config.plugins = {
    ...fixture.config.plugins,
    allow: [...(fixture.config.plugins?.allow ?? []), "browser"],
    entries: {
      ...fixture.config.plugins?.entries,
      browser: { enabled: true },
    },
  };
}

describe("gateway close sandbox browser bridges", () => {
  const activeBridges: BrowserBridge[] = [];

  afterEach(async () => {
    BROWSER_BRIDGES.clear();
    while (activeBridges.length > 0) {
      const bridge = activeBridges.pop()!;
      if (bridge.server.listening) {
        await stopBrowserBridgeServer(bridge.server).catch(() => {});
      }
    }
  });

  it("retires cached sandbox browser bridge listeners during real Gateway shutdown", async () => {
    const fixture = await createGatewayMetadataCloseFixture("gateway-sandbox-browser-bridges");
    try {
      enableBundledBrowserPlugin(fixture);
      const { server } = await fixture.startServer();
      const bridge = await startBrowserBridgeServer({
        resolved: createTestResolvedBrowserConfig(),
        host: "127.0.0.1",
        port: 0,
        authToken: "sandbox-close-test-token",
      });
      activeBridges.push(bridge);
      BROWSER_BRIDGES.set("agent:main:cron:isolated", {
        bridge,
        containerName: "openclaw-sbx-browser-close-test",
        authToken: "sandbox-close-test-token",
      });

      const beforeRes = await fetch(`${bridge.baseUrl}/sandbox/novnc`);
      expect(beforeRes.status).toBe(401);
      expect(beforeRes.headers.get("x-powered-by")).toBe("Express");
      expect(bridge.server.listening).toBe(true);
      expect(BROWSER_BRIDGES.size).toBe(1);

      await server.close({ reason: "sigterm" });

      expect(bridge.server.listening).toBe(false);
      expect(BROWSER_BRIDGES.size).toBe(0);
      await expect(fetch(`${bridge.baseUrl}/sandbox/novnc`)).rejects.toThrow();
    } finally {
      await fixture.cleanup();
    }
  });

  it("still stops sibling bridges and reports the failure when one bridge close rejects", async () => {
    const failingBridge = await startBrowserBridgeServer({
      resolved: createTestResolvedBrowserConfig(),
      host: "127.0.0.1",
      port: 0,
      authToken: "sandbox-close-fail-token",
    });
    const healthyBridge = await startBrowserBridgeServer({
      resolved: createTestResolvedBrowserConfig(),
      host: "127.0.0.1",
      port: 0,
      authToken: "sandbox-close-ok-token",
    });
    activeBridges.push(failingBridge, healthyBridge);

    const originalClose = failingBridge.server.close.bind(failingBridge.server);
    let injected = false;
    const closeSpy = vi.spyOn(failingBridge.server, "close").mockImplementation(((
      cb?: (err?: Error) => void,
    ) => {
      if (!injected) {
        injected = true;
        cb?.(new Error("injected bridge close failure"));
        return failingBridge.server;
      }
      return originalClose(cb);
    }) as typeof failingBridge.server.close);

    BROWSER_BRIDGES.set("agent:main:cron:failing", {
      bridge: failingBridge,
      containerName: "openclaw-sbx-browser-fail",
      authToken: "sandbox-close-fail-token",
    });
    BROWSER_BRIDGES.set("agent:main:cron:healthy", {
      bridge: healthyBridge,
      containerName: "openclaw-sbx-browser-ok",
      authToken: "sandbox-close-ok-token",
    });

    const createDeps = createGatewayCloseTestDepsFactory({
      disposeAllBundleLspRuntimes: vi.fn(async () => {}),
      drainRetainedEmbeddingProviders: vi.fn(async () => {}),
      stopGmailWatcher: vi.fn(async () => {}),
      disposeAllCodeModeRuns: vi.fn(async () => {}),
      closeProviderTransportDispatcherPool: vi.fn(async () => {}),
    });
    const closeGateway = createGatewayCloseTestHandlerFactory({
      prepareGatewayClose,
      completeGatewayClose,
    })(createDeps());

    await expect(closeGateway({ reason: "sigterm" })).rejects.toThrow(
      "injected bridge close failure",
    );

    expect(healthyBridge.server.listening).toBe(false);
    expect(BROWSER_BRIDGES.has("agent:main:cron:healthy")).toBe(false);
    expect(BROWSER_BRIDGES.has("agent:main:cron:failing")).toBe(true);

    closeSpy.mockRestore();
    await stopBrowserBridgeServer(failingBridge.server);
    expect(failingBridge.server.listening).toBe(false);
  });

  it("closes cleanly with zero warnings when no sandbox browser bridges are cached", async () => {
    expect(BROWSER_BRIDGES.size).toBe(0);
    const createDeps = createGatewayCloseTestDepsFactory({
      disposeAllBundleLspRuntimes: vi.fn(async () => {}),
      drainRetainedEmbeddingProviders: vi.fn(async () => {}),
      stopGmailWatcher: vi.fn(async () => {}),
      disposeAllCodeModeRuns: vi.fn(async () => {}),
      closeProviderTransportDispatcherPool: vi.fn(async () => {}),
    });
    const closeGateway = createGatewayCloseTestHandlerFactory({
      prepareGatewayClose,
      completeGatewayClose,
    })(createDeps());

    const result = await closeGateway({ reason: "sigterm" });
    expect(result.warnings).toEqual([]);
    expect(BROWSER_BRIDGES.size).toBe(0);
  });
});
