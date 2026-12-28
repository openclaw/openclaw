import { readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createPluginRuntimeStore } from "../plugin-sdk/runtime-store.js";
import { createUnavailableRuntime } from "../plugins/api-builder.js";
import { createPluginRecord } from "../plugins/loader-records.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { projectPluginContributions } from "../plugins/registry-contributions.js";
import { adoptPluginRegistryRecords } from "../plugins/registry-lifecycle.js";
import type { PluginGatewayDiscoveryServiceRegistration } from "../plugins/registry-types.js";
import { createEmptyPluginRegistry, createPluginRegistry } from "../plugins/registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { captureFullEnv } from "../test-utils/env.js";

type WriteWideAreaGatewayZone = typeof import("../infra/widearea-dns.js").writeWideAreaGatewayZone;
type ResolveWideAreaDiscoveryDomain =
  typeof import("../infra/widearea-dns.js").resolveWideAreaDiscoveryDomain;

const mocks = vi.hoisted(() => ({
  pickPrimaryTailnetIPv4: vi.fn(() => "100.64.0.10"),
  pickPrimaryTailnetIPv6: vi.fn(() => undefined as string | undefined),
  resolveWideAreaDiscoveryDomain: vi.fn<ResolveWideAreaDiscoveryDomain>(() => "openclaw.internal."),
  writeWideAreaGatewayZone: vi.fn<WriteWideAreaGatewayZone>(async () => ({
    changed: true,
    zonePath: "/tmp/openclaw.internal.db",
  })),
  getTailnetHostname: vi.fn(async () => "gateway.tailnet.example.ts.net"),
}));

vi.mock("../infra/tailnet.js", () => ({
  pickPrimaryTailnetIPv4: mocks.pickPrimaryTailnetIPv4,
  pickPrimaryTailnetIPv6: mocks.pickPrimaryTailnetIPv6,
}));

vi.mock("../infra/widearea-dns.js", () => ({
  resolveWideAreaDiscoveryDomain: mocks.resolveWideAreaDiscoveryDomain,
  writeWideAreaGatewayZone: mocks.writeWideAreaGatewayZone,
}));

vi.mock("../infra/tailscale.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/tailscale.js")>()),
  getTailnetHostname: mocks.getTailnetHostname,
}));

const { startGatewayDiscovery } = await import("./server-discovery-runtime.js");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
type Advertise = PluginGatewayDiscoveryServiceRegistration["service"]["advertise"];

const makeLogs = () => ({
  info: vi.fn(),
  warn: vi.fn(),
});
let logs = makeLogs();

type DiscoveryOptions = Partial<Parameters<typeof startGatewayDiscovery>[0]>;
const releases: Array<() => void> = [];
const disposals: Array<() => Promise<void>> = [];
const joins: Promise<unknown>[] = [];
async function startDiscovery(
  gatewayDiscoveryServices: readonly PluginGatewayDiscoveryServiceRegistration[],
  overrides: DiscoveryOptions = {},
) {
  const discovery = await startGatewayDiscovery({
    machineDisplayName: "Lab Mac",
    port: 18789,
    tailscaleMode: "serve",
    logDiscovery: logs,
    gatewayDiscoveryServices,
    ...overrides,
  });
  disposals.push(discovery.stop);
  return discovery;
}

const makeDiscoveryService = (
  id: string,
  params: { stop?: () => void | Promise<void>; advertise?: Advertise } = {},
) => {
  const advertise = params.advertise ?? vi.fn(async () => ({ stop: params.stop }));
  return {
    pluginId: id,
    pluginName: id,
    source: "test",
    id: id.trim(),
    service: { id, advertise },
    advertise,
  };
};

function latestZoneParams(): Parameters<WriteWideAreaGatewayZone>[0] {
  const call = mocks.writeWideAreaGatewayZone.mock.lastCall;
  if (!call) {
    throw new Error("Expected wide-area gateway zone to be written");
  }
  return call[0];
}

function expectCalls(...calls: [unknown, number][]) {
  for (const [mock, count] of calls) {
    expect(mock).toHaveBeenCalledTimes(count);
  }
}

function deferredAdvertisement(id: string, phase: "pending" | "ready" = "pending") {
  const result = createDeferredCore<{ stop: () => void }>();
  const stop = vi.fn();
  const acquire: Advertise = () =>
    phase === "pending" ? result.promise : Promise.resolve({ stop });
  const advertise = vi.fn<Advertise>(acquire);
  releases.push(() => result.resolve({ stop }));
  return {
    ...makeDiscoveryService(id, { advertise }),
    advertise,
    acquire,
    stop,
    resolve: () => result.resolve({ stop }),
  };
}

async function startTimedDiscovery(
  services: readonly PluginGatewayDiscoveryServiceRegistration[],
  options: DiscoveryOptions = {},
) {
  vi.useFakeTimers();
  process.env.OPENCLAW_GATEWAY_DISCOVERY_ADVERTISE_TIMEOUT_MS = "10";
  const starting = startDiscovery(services, options);
  await vi.advanceTimersByTimeAsync(10);
  return starting;
}

describe("startGatewayDiscovery", () => {
  const envSnapshot = captureFullEnv();
  beforeEach(() => {
    process.env.NODE_ENV = "development";
    delete process.env.VITEST;
    process.env.OPENCLAW_CLI_PATH = "/usr/local/bin/openclaw";
    delete process.env.OPENCLAW_TAILNET_DNS;
    logs = makeLogs();
  });

  afterEach(async () => {
    try {
      for (const release of releases.splice(0)) {
        release();
      }
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(0);
      }
      await Promise.all(joins.splice(0));
      for (const dispose of disposals.splice(0).toReversed()) {
        await dispose();
      }
    } finally {
      vi.useRealTimers();
      envSnapshot.restore();
      vi.clearAllMocks();
      mocks.getTailnetHostname.mockReset();
      mocks.getTailnetHostname.mockResolvedValue("gateway.tailnet.example.ts.net");
    }
  });

  it.each([
    ["studio.tailnet.ts.net.", "studio.tailnet.ts.net"],
    [undefined, undefined],
  ])("uses only the env hint %s when tailscale is disabled", async (hint, tailnetDns) => {
    if (hint) {
      process.env.OPENCLAW_TAILNET_DNS = hint;
    }
    const service = makeDiscoveryService("bonjour");
    await startDiscovery([service], { tailscaleMode: "off" });
    expect(service.advertise).toHaveBeenCalledWith(expect.objectContaining({ tailnetDns }));
    expect(mocks.getTailnetHostname).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")(
    "advertises the tailnet name read from the macOS app executable",
    async () => {
      const bin = tempDirs.make("openclaw-discovery-tailscale-");
      symlinkSync(
        fileURLToPath(
          new URL("../../test/fixtures/tailscale-macos-app-fixture.mjs", import.meta.url),
        ),
        path.join(bin, "tailscale"),
      );
      process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
      delete process.env.TAILSCALE_BE_CLI;
      delete process.env.OPENCLAW_TAILNET_DNS;
      const { getTailnetHostname } =
        await vi.importActual<typeof import("../infra/tailscale.js")>("../infra/tailscale.js");
      mocks.getTailnetHostname.mockImplementationOnce(getTailnetHostname);
      const service = makeDiscoveryService("bonjour");
      await startDiscovery([service]);
      expect(service.advertise).toHaveBeenCalledWith(
        expect.objectContaining({ tailnetDns: "mac.tailnet.ts.net" }),
      );
    },
  );

  it("preserves getter discovery descriptors in their projected scope", async () => {
    const builder = createPluginRegistry({
      logger: { ...makeLogs(), error() {} },
      runtime: createUnavailableRuntime("setup-only", "native-discovery"),
      activateGlobalSideEffects: false,
    });
    const record = createPluginRecord({
      id: "native-discovery",
      source: "test",
      origin: "workspace",
      enabled: true,
      configSchema: false,
    });
    builder.registry.plugins.push(record);
    const instance = new PluginInstance(record.id, { record, registry: builder.registry });
    disposals.push(async () => {
      await instance.dispose();
    });
    const store = createPluginRuntimeStore<object>("discovery runtime missing");
    const runtime = {};
    const calls: Array<{ phase: string; value: number; runtime: object | null }> = [];
    class NativeAdvertisement extends Date {
      readonly id = "native-discovery";
      async advertise() {
        calls.push({ phase: "advertise", value: this.getTime(), runtime: store.tryGetRuntime() });
        return this;
      }
      stop() {
        calls.push({ phase: "stop", value: this.getTime(), runtime: store.tryGetRuntime() });
      }
    }
    const service = new NativeAdvertisement(37);
    let reads = 0;
    Object.defineProperty(service, "id", {
      get() {
        if (reads++ > 0) {
          throw new Error("discovery id must only be read at admission");
        }
        return " native-discovery ";
      },
    });
    instance.run(() => {
      store.setRuntime(runtime);
      builder.createApi(record, { config: {} }).registerGatewayDiscoveryService(service);
    });
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(record);
    projectPluginContributions(builder.registry, record, registry);
    adoptPluginRegistryRecords(registry);
    const discovery = await startDiscovery(registry.gatewayDiscoveryServices);
    await discovery.stop();
    expect(calls).toEqual([
      { phase: "advertise", value: 37, runtime },
      { phase: "stop", value: 37, runtime },
    ]);
    expect(calls.every((call) => call.runtime === runtime)).toBe(true);
  });

  it("omits invalid SSH discovery ports", async () => {
    process.env.OPENCLAW_SSH_PORT = "2222abc";
    const service = makeDiscoveryService("bonjour");
    await startDiscovery([service], {
      discovery: { mdns: { mode: "full" } },
    });
    expect(service.advertise).toHaveBeenCalledWith(expect.objectContaining({ sshPort: undefined }));
  });

  it("uses the default discovery timeout for partial timeout env values", async () => {
    vi.useFakeTimers();
    process.env.OPENCLAW_GATEWAY_DISCOVERY_ADVERTISE_TIMEOUT_MS = "10abc";
    const stuck = makeDiscoveryService("stuck-discovery", {
      advertise: vi.fn(() => new Promise<void>(() => {})),
    });
    const resultPromise = startDiscovery([stuck]);
    await vi.advanceTimersByTimeAsync(10);
    expect(logs.warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_990);
    await resultPromise;
    expect(logs.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("timed out after 5000ms"),
    );
  });

  it("waits for delayed discovery when the configured timeout exceeds Node's timer range", async () => {
    process.env.OPENCLAW_GATEWAY_DISCOVERY_ADVERTISE_TIMEOUT_MS = "2147483648";

    const stop = vi.fn();
    const service = makeDiscoveryService("slow-discovery", {
      advertise: vi.fn(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
        return { stop };
      }),
    });
    const startedAt = Date.now();
    const result = await startDiscovery([service]);
    const elapsedMs = Date.now() - startedAt;

    await result.stop();

    expect(elapsedMs).toBeGreaterThanOrEqual(25);
    expect(logs.warn).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("skips local discovery services for truthy OPENCLAW_DISABLE_BONJOUR values", async () => {
    process.env.OPENCLAW_DISABLE_BONJOUR = "yes";

    const service = makeDiscoveryService("bonjour");
    await startDiscovery([service]);

    expect(service.advertise).not.toHaveBeenCalled();
  });

  it("logs a warning and skips zone writes when wide-area config is invalid", async () => {
    const widearea = await vi.importActual<typeof import("../infra/widearea-dns.js")>(
      "../infra/widearea-dns.js",
    );
    mocks.resolveWideAreaDiscoveryDomain.mockImplementationOnce(
      widearea.resolveWideAreaDiscoveryDomain,
    );

    await startDiscovery([], {
      discovery: { mdns: { mode: "off" }, wideArea: { domain: "foo/bar" } },
    });

    expect(mocks.writeWideAreaGatewayZone).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("set discovery.wideArea.domain"),
    );
  });

  it("publishes a complete display name and explains omitted hints with mDNS off", async () => {
    const widearea = await vi.importActual<typeof import("../infra/widearea-dns.js")>(
      "../infra/widearea-dns.js",
    );
    const utils = await import("../utils.js");
    const original = utils.CONFIG_DIR;
    const stateDir = tempDirs.make("widearea-discovery-");
    const domain = "openclaw.internal.";
    const machineDisplayName = "🚀".repeat(60);
    process.env.OPENCLAW_TAILNET_DNS = `${("a".repeat(60) + ".").repeat(4)}x`;
    utils.pinConfigDir({ ...process.env, OPENCLAW_STATE_DIR: stateDir });
    try {
      mocks.writeWideAreaGatewayZone
        .mockImplementationOnce(widearea.writeWideAreaGatewayZone)
        .mockImplementationOnce(widearea.writeWideAreaGatewayZone);
      const discovery = await startDiscovery([], {
        machineDisplayName,
        discovery: { mdns: { mode: "off" }, wideArea: { domain } },
      });
      const zone = readFileSync(widearea.getWideAreaZonePath(domain), "utf8");
      expect(zone).toContain(`"displayName=${machineDisplayName}"`);
      expect(zone).not.toContain("tailnetDns=");
      const warning = "wide-area DNS-SD: omitting tailnetDns, TXT entry exceeds 255 bytes";
      expect(logs.warn).toHaveBeenCalledExactlyOnceWith(warning);
      logs.warn.mockClear();
      await discovery.update({ gatewayDiscoveryServices: [] });
      expect(logs.info).toHaveBeenLastCalledWith(
        expect.stringContaining("wide-area DNS-SD unchanged"),
      );
      expect(logs.warn).toHaveBeenCalledExactlyOnceWith(warning);
    } finally {
      utils.pinConfigDir({ ...process.env, OPENCLAW_STATE_DIR: original });
    }
  });

  it("replaces advertisements and wide-area metadata across live mode and registry changes", async () => {
    process.env.OPENCLAW_SSH_PORT = "2222";
    const stopped: string[] = [];
    const stop = vi.fn(() => {
      stopped.push("bonjour");
    });
    const service = makeDiscoveryService("bonjour", { stop });
    const peer = makeDiscoveryService("peer", {
      stop: () => {
        stopped.push("peer");
      },
    });
    const discovery = await startDiscovery([service, peer], {
      discovery: { mdns: { mode: "full" }, wideArea: { domain: "openclaw.internal." } },
      gatewayTls: { enabled: true, fingerprintSha256: "fingerprint" },
      gatewayDirectReachable: true,
    });
    expect(service.advertise).toHaveBeenCalledWith({
      machineDisplayName: "Lab Mac",
      gatewayPort: 18789,
      gatewayTlsEnabled: true,
      gatewayTlsFingerprintSha256: "fingerprint",
      gatewayDirectReachable: true,
      sshPort: 2222,
      tailnetDns: "gateway.tailnet.example.ts.net",
      cliPath: "/usr/local/bin/openclaw",
      minimal: false,
    });
    expect(peer.advertise).toHaveBeenCalledOnce();
    expect(logs.warn).not.toHaveBeenCalled();
    for (const [index, mode] of (["minimal", "full", "minimal", "off"] as const).entries()) {
      await discovery.update({ mdnsMode: mode });
      if (index === 0) {
        expect(stopped).toEqual(["peer", "bonjour"]);
      }
      const full = mode === "full";
      expect(latestZoneParams()).toMatchObject({
        domain: "openclaw.internal.",
        gatewayPort: 18789,
        gatewayTlsEnabled: true,
        gatewayTlsFingerprintSha256: "fingerprint",
        gatewayDirectReachable: true,
        cliPath: full ? "/usr/local/bin/openclaw" : undefined,
        sshPort: full ? 2222 : undefined,
      });
    }
    expectCalls([service.advertise, 4], [stop, 4]);
    expect(service.advertise).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ minimal: false, sshPort: 2222 }),
    );
    await discovery.update({ mdnsMode: undefined });
    expect(service.advertise).toHaveBeenLastCalledWith(
      expect.objectContaining({ minimal: true, cliPath: undefined, sshPort: undefined }),
    );
    await discovery.update({ mdnsMode: "minimal" });
    expect(service.advertise).toHaveBeenCalledTimes(5);
    const next = makeDiscoveryService("next");
    await discovery.update({ gatewayDiscoveryServices: [next] });
    expect(stop).toHaveBeenCalledTimes(5);
    expect(next.advertise).toHaveBeenCalledWith(expect.objectContaining({ minimal: true }));
    await discovery.stop();
    await discovery.stop();
    expect(stop).toHaveBeenCalledTimes(5);
  });

  it.each(["ready", "pending"] as const)(
    "replaces %s advertisements on TLS fingerprint change",
    async (phase) => {
      const old = deferredAdvertisement("bonjour", phase);
      const oldStop = old.stop;
      const nextStop = vi.fn();
      const advertise = old.advertise
        .mockImplementationOnce(old.acquire)
        .mockResolvedValue({ stop: nextStop });
      const discovery = await startTimedDiscovery([old], {
        discovery: { mdns: { mode: "full" }, wideArea: { domain: "openclaw.internal." } },
        gatewayTls: { enabled: true, fingerprintSha256: "old-fingerprint" },
      });
      await discovery.update({ gatewayTlsFingerprintSha256: "next-fingerprint" });
      expect(advertise).toHaveBeenCalledTimes(2);
      expect(advertise).toHaveBeenLastCalledWith(
        expect.objectContaining({
          gatewayTlsEnabled: true,
          gatewayTlsFingerprintSha256: "next-fingerprint",
          minimal: false,
        }),
      );
      expect(latestZoneParams().gatewayTlsFingerprintSha256).toBe("next-fingerprint");
      expect(oldStop).toHaveBeenCalledTimes(phase === "ready" ? 1 : 0);

      old.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expectCalls([oldStop, 1], [nextStop, 0]);

      await discovery.update({ gatewayTlsFingerprintSha256: "next-fingerprint" });
      expectCalls([advertise, 2], [mocks.writeWideAreaGatewayZone, 2]);
      await discovery.stop();
      expectCalls([oldStop, 1], [nextStop, 1]);
    },
  );

  it.each(["ready", "pending"] as const)(
    "retains %s advertisements during selective replacement",
    async (phase) => {
      const retained = deferredAdvertisement("retained", phase);
      const retainedStop = retained.stop;
      const changedStop = vi.fn();
      const changed = makeDiscoveryService("changed", { stop: changedStop });
      const discovery = await startTimedDiscovery([changed, retained]);
      await discovery.update({ gatewayDiscoveryServices: [retained] });
      expectCalls([changedStop, 1], [retainedStop, 0]);
      const next = makeDiscoveryService("changed");
      const updating = discovery.update({ gatewayDiscoveryServices: [next, retained] });
      await vi.advanceTimersByTimeAsync(10);
      await updating;
      retained.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expectCalls([retained.advertise, 1], [retainedStop, 0], [next.advertise, 1]);
      await discovery.stop();
      expect(retainedStop).toHaveBeenCalledOnce();
    },
  );

  it.each(["throw", "reject", "handle"] as const)(
    "retries %s acquisition without repeating acquired work",
    async (failure) => {
      const stop = vi.fn();
      const failureError = new Error("advertisement unavailable");
      const advertise = vi.fn<Advertise>(() => Promise.resolve({ stop }));
      advertise.mockImplementationOnce(() => {
        if (failure === "throw") {
          throw failureError;
        }
        if (failure === "reject") {
          return Promise.reject(failureError);
        }
        return Promise.resolve({
          get stop(): () => void {
            throw failureError;
          },
        });
      });
      const service = makeDiscoveryService("retry", { advertise });
      const retainedStop = vi.fn();
      const retained = makeDiscoveryService("retained", { stop: retainedStop });
      const discovery = await startDiscovery([service, retained]);
      expect(advertise).toHaveBeenCalledOnce();
      expect(logs.warn).toHaveBeenCalledWith(expect.stringContaining(failureError.message));
      for (let update = 0; update < 2; update++) {
        await discovery.update({ gatewayDiscoveryServices: [service, retained] });
        expect(advertise).toHaveBeenCalledTimes(failure === "handle" ? 1 : 2);
        expectCalls([retained.advertise, 1], [stop, 0], [retainedStop, 0]);
      }
      await discovery.stop();
      expectCalls([stop, failure === "handle" ? 0 : 1], [retainedStop, 1]);
    },
  );

  it.each(["off", "shutdown"] as const)("retires late advertisements after %s", async (action) => {
    const late = deferredAdvertisement("late");
    const stop = late.stop;
    const discovery = await startTimedDiscovery([late]);
    if (action === "off") {
      await discovery.update({ mdnsMode: "off" });
    } else {
      await discovery.stop();
    }
    late.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledOnce();
    await discovery.stop();
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    { action: "replacement", olderGeneration: false, boundary: "stop" },
    { action: "shutdown", olderGeneration: false, boundary: "stop" },
    { action: "replacement", olderGeneration: true, boundary: "stop" },
    { action: "shutdown", olderGeneration: true, boundary: "stop" },
    { action: "replacement", olderGeneration: false, boundary: "DNS" },
    { action: "off", olderGeneration: false, boundary: "DNS" },
    { action: "replacement", olderGeneration: false, boundary: "advertise" },
  ] as const)(
    "drains $boundary before $action (older: $olderGeneration)",
    async ({ action, olderGeneration, boundary }) => {
      const lateAdvertisement = createDeferredCore<{ stop: () => Promise<void> }>();
      const activeStopping = createDeferredCore();
      const activeStopped = createDeferredCore();
      const metadata = createDeferredCore<string>();
      const lateStopped = createDeferredCore();
      const stopLate = vi.fn(() => lateStopped.promise);
      releases.push(() => {
        activeStopped.resolve();
        metadata.resolve("gateway.tailnet.example.ts.net");
        lateAdvertisement.resolve({ stop: stopLate });
        lateStopped.resolve();
      });
      const next = makeDiscoveryService("next");
      const pause = () => {
        activeStopping.resolve();
        return activeStopped.promise;
      };
      const active = makeDiscoveryService(
        "active",
        boundary === "advertise" ? { advertise: pause } : { stop: pause },
      );
      const discovery = await startTimedDiscovery(
        [
          makeDiscoveryService("late", { advertise: () => lateAdvertisement.promise }),
          ...(boundary === "stop" && !olderGeneration ? [active] : []),
        ],
        action === "off" ? { discovery: { wideArea: { domain: "openclaw.internal." } } } : {},
      );
      if (olderGeneration) {
        await discovery.update({ gatewayDiscoveryServices: [active] });
      }
      if (boundary === "DNS") {
        mocks.getTailnetHostname.mockImplementationOnce(() => {
          activeStopping.resolve();
          return metadata.promise;
        });
      }
      let settled = false;
      const transition = (
        action === "replacement"
          ? discovery.update({
              gatewayDiscoveryServices: boundary === "advertise" ? [active, next] : [next],
            })
          : action === "off"
            ? discovery.update({ mdnsMode: "off" })
            : discovery.stop()
      ).then(() => {
        settled = true;
      });
      joins.push(transition);
      await activeStopping.promise;
      lateAdvertisement.resolve({ stop: stopLate });
      await vi.advanceTimersByTimeAsync(0);
      activeStopped.resolve();
      metadata.resolve("gateway.tailnet.example.ts.net");
      await vi.advanceTimersByTimeAsync(0);
      expect(stopLate).toHaveBeenCalledOnce();
      expect(settled).toBe(false);
      expect(next.advertise).not.toHaveBeenCalled();
      lateStopped.resolve();
      await transition;
      expect(settled).toBe(true);
      expect(next.advertise).toHaveBeenCalledTimes(action === "replacement" ? 1 : 0);
      await discovery.stop();
      expect(stopLate).toHaveBeenCalledOnce();
    },
  );

  it("fences pending metadata resolution before advertising or writing a stale zone", async () => {
    const service = makeDiscoveryService("bonjour");
    const discovery = await startDiscovery([service], {
      discovery: { mdns: { mode: "off" }, wideArea: { domain: "openclaw.internal." } },
      tailscaleMode: "serve",
    });
    const resolving = createDeferredCore();
    const dns = createDeferredCore<string>();
    releases.push(() => dns.resolve("gateway.tailnet.example.ts.net"));
    mocks.getTailnetHostname.mockImplementationOnce(() => {
      resolving.resolve();
      return dns.promise;
    });
    const full = discovery.update({ mdnsMode: "full" });
    await resolving.promise;
    const off = discovery.update({ mdnsMode: "off" });
    dns.resolve("gateway.tailnet.example.ts.net");
    await Promise.all([full, off]);
    expect(service.advertise).not.toHaveBeenCalled();
    expect(mocks.writeWideAreaGatewayZone).toHaveBeenCalledTimes(2);
    expect(latestZoneParams().cliPath).toBeUndefined();
    await discovery.stop();
    await discovery.update({ mdnsMode: "full" });
    expect(service.advertise).not.toHaveBeenCalled();
    expect(mocks.writeWideAreaGatewayZone).toHaveBeenCalledTimes(2);
  });

  it("consumes a shared advertisement once when overlapping updates retire it", async () => {
    const gate = createEnteredGate();
    releases.push(() => gate.release());
    const stop = vi.fn(() => {
      return gate.hold();
    });
    const service = makeDiscoveryService("retained", { stop });
    const discovery = await startDiscovery([service]);
    const retaining = discovery.update({ gatewayDiscoveryServices: [service] });
    const disabling = discovery.update({ mdnsMode: "off" });
    joins.push(retaining, disabling);
    await gate.entered;
    expect(stop).toHaveBeenCalledOnce();
    gate.release();
    await Promise.all([retaining, disabling]);
    expect(stop).toHaveBeenCalledOnce();
    expect(service.advertise).toHaveBeenCalledOnce();
    await discovery.stop();
    expect(stop).toHaveBeenCalledOnce();
  });
});
