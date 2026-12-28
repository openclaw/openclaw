import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { DesktopHostConfig } from "../../config/types.desktop.js";
import { isSecretValueRegisteredForRedaction } from "../../logging/secret-redaction-registry.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "../device-revocation.js";
import { invalidateGatewayPolicyClient } from "../server/ws-policy-close.js";
import { createSocketServer, listenLoopback } from "./desktop.test-support.js";
import {
  createHostDesktopService,
  createHostDesktopSource,
  inspectHostDesktop,
  inspectHostDesktopSetup,
} from "./host-source.js";
import type { ManagedLinuxDesktop } from "./managed-linux.js";
import * as managedLinux from "./managed-linux.js";
import { releaseDesktopObserverToken } from "./observe-bridge.js";
import { resolveDesktopObserveRequester } from "./observe-requester.js";
import * as rfbProbe from "./rfb-probe.js";
import { createDesktopSessionRegistry } from "./session-registry.js";

const cleanups: Array<() => Promise<void>> = [];
let completedVncProbes = 0;
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  vi.restoreAllMocks();
  vi.useRealTimers();
  completedVncProbes = 0;
});
async function listenRfb(params?: { banner?: string; securityTypes?: number[] }) {
  const shutdown = params ? cleanups : [];
  const { server } = createSocketServer(shutdown, (socket) => {
    socket.write(Buffer.from(params?.banner ?? "RFB 003.008\n", "ascii"));
    const types = params?.securityTypes;
    const replies = types
      ? [Buffer.from([types.length, ...types]), ...[16, 4, 24].map((size) => Buffer.alloc(size))]
      : [];
    socket.on("data", () => {
      const reply = replies.shift();
      if (reply) {
        socket.write(reply);
        completedVncProbes += Number(replies.length === 0);
      }
    });
  });
  const port = await listenLoopback(server);
  if (!params) {
    await shutdown[0]!();
  }
  return port;
}

const managedAttachment = {
  attachment: { kind: "tcp" as const, host: "127.0.0.1" as const, port: 46_001 },
  auth: "vnc-password" as const,
  vncPassword: "managed-secret",
};
const onStop = async () => undefined;
const unreachable = () =>
  vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue({ kind: "unreachable" });
function fakeManagedDesktop(
  status: ReturnType<ManagedLinuxDesktop["status"]> = { state: "not-started" },
  acquired: Partial<Awaited<ReturnType<ManagedLinuxDesktop["acquire"]>>> = {},
) {
  let active = true;
  const leases = new Set<{ onStop(): Promise<void> }>();
  const acquire = vi.fn(async () => {
    active = true;
    return { ...managedAttachment, ...acquired };
  });
  const acquireComputer = vi.fn(async (params: { onStop(): Promise<void> }) => {
    leases.add(params);
    return {
      env: { DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: "unix:path=/managed/bus" },
      isCurrent: () => active && leases.has(params),
      release: () => {
        leases.delete(params);
      },
    };
  });
  const stop = vi.fn(async () => {
    active = false;
    await Promise.all([...leases].map(async (lease) => await lease.onStop()));
    leases.clear();
  });
  const managed: ManagedLinuxDesktop = { acquire, acquireComputer, stop, status: () => status };
  return { acquire, acquireComputer, managed, stop };
}

function hostService(getConfig: () => DesktopHostConfig) {
  const registry = createDesktopSessionRegistry();
  cleanups.push(() => registry.stopAll());
  const service = createHostDesktopService({ getConfig, registry });
  return { service, registry };
}

function managedService(
  managedDesktop: ManagedLinuxDesktop,
  getConfig = (): DesktopHostConfig => ({ enabled: true, managed: true }),
) {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(managedLinux, "createManagedLinuxDesktop").mockReturnValue(managedDesktop);
  return hostService(getConfig);
}

describe("gateway host desktop source", () => {
  it.each<[string, Parameters<typeof listenRfb>[0], "ready" | "unsupported" | "needs-server"]>([
    ["VncAuth", { securityTypes: [2] }, "ready"],
    ["Screen Sharing", { banner: "RFB 003.889\n", securityTypes: [30] }, "ready"],
    ["unauthenticated VNC", { securityTypes: [1] }, "unsupported"],
    ["VeNCrypt", { securityTypes: [19] }, "unsupported"],
    ["another service", { banner: "HTTP/1.1 200" }, "unsupported"],
    ["missing server", undefined, "needs-server"],
  ])("discovers %s for setup while desktop access stays disabled", async (_, server, state) => {
    const port = await listenRfb(server);
    const config = Object.freeze({
      enabled: false,
      port,
      passwordFile: "/nonexistent/desktop-password",
    });
    const probeRfb = vi.spyOn(rfbProbe, "probeRfbServer");
    await expect(inspectHostDesktop({ config })).resolves.toMatchObject({
      status: { enabled: false, state: "disabled" },
    });
    expect(probeRfb).not.toHaveBeenCalled();
    const readFile = vi.spyOn(fs, "readFile");
    const inspection = await inspectHostDesktopSetup({ config, platform: "darwin" });
    if (state === "ready") {
      expect(inspection).toEqual({ state });
    } else {
      expect(inspection).toMatchObject({ state });
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(config.enabled).toBe(false);
  });

  it("discovers managed setup without starting it and preserves attached-server precedence", async () => {
    const createManaged = vi.spyOn(managedLinux, "createManagedLinuxDesktop");
    const probeRfb = unreachable();
    const config = { enabled: false, managed: true };
    const inspect = (platform: NodeJS.Platform = "linux", port?: number) =>
      inspectHostDesktopSetup({ config: { ...config, port }, platform });
    await expect(inspect()).resolves.toEqual({ state: "managed" });
    await expect(inspect("linux", 5901)).resolves.toMatchObject({ state: "needs-server" });
    await expect(inspect("darwin")).resolves.toMatchObject({
      state: "unsupported",
    });
    probeRfb.mockResolvedValue({ kind: "rfb", securityTypes: [2] });
    await expect(inspect()).resolves.toEqual({ state: "ready" });
    expect(createManaged).not.toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof listenRfb>[0], string]>([
    [
      "unauthenticated VNC",
      { securityTypes: [1] },
      "refusing unauthenticated VNC server on 127.0.0.1:$PORT",
    ],
    ["VeNCrypt", { securityTypes: [19] }, "VeNCrypt is not supported"],
    [
      "a non-VNC occupant",
      { banner: "HTTP/1.1 200" },
      "desktop.host.port $PORT is occupied by a non-VNC service; configure desktop.host.port",
    ],
    ["an unreachable server", undefined, "apt install tigervnc-standalone-server"],
  ])("refuses %s with setup guidance", async (_, server, error) => {
    const port = await listenRfb(server);
    const source = createHostDesktopSource({ config: { enabled: true, port }, platform: "linux" });
    await expect(source.acquire()).rejects.toThrow(error.replace("$PORT", String(port)));
  });

  it.each(["prompt", "password-file", "explicit-port", "default-port", "managed"] as const)(
    "selects the configured VncAuth source (%s)",
    async (mode) => {
      const withPassword = mode === "password-file";
      const managedMode = mode !== "prompt" && mode !== "password-file";
      const explicitPort = mode !== "default-port" && mode !== "managed";
      const port = explicitPort ? await listenRfb({ securityTypes: [2] }) : 5900;
      const password = "desktop-secret";
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-host-desktop-"));
      cleanups.push(async () => fs.rm(root, { recursive: true, force: true }));
      const passwordFile = withPassword ? path.join(root, "passwd") : undefined;
      if (passwordFile) {
        await fs.writeFile(passwordFile, `${password}\n`);
      }
      const managed = fakeManagedDesktop();
      if (!explicitPort) {
        vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue(
          mode === "managed" ? { kind: "unreachable" } : { kind: "rfb", securityTypes: [2] },
        );
      }
      const source = createHostDesktopSource({
        config: {
          enabled: true,
          port: explicitPort ? port : undefined,
          passwordFile: mode === "managed" ? "/nonexistent/desktop-password" : passwordFile,
          managed: managedMode,
        },
        platform: "linux",
        managedDesktop: managed.managed,
      });
      await expect(source.acquire()).resolves.toEqual(
        mode === "managed"
          ? managedAttachment
          : {
              attachment: { kind: "tcp", host: "127.0.0.1", port },
              auth: "vnc-password",
              ...(withPassword ? { vncPassword: password } : {}),
            },
      );
      if (withPassword) {
        expect(isSecretValueRegisteredForRedaction(password)).toBe(true);
        expect(completedVncProbes).toBe(1);
      }
      expect(managed.acquire).toHaveBeenCalledTimes(mode === "managed" ? 1 : 0);
      if (managedMode && mode !== "managed") {
        await expect(source.acquireComputer({ onStop })).rejects.toThrow(
          "selected host desktop is an external VNC server",
        );
        expect(managed.acquireComputer).not.toHaveBeenCalled();
      }
    },
  );
  it("attaches ARD and keeps account credentials only in the observer token", async () => {
    const port = await listenRfb({ banner: "RFB 003.889\n", securityTypes: [30] });
    const { service } = hostService(() => ({ enabled: true, port }));
    await expect(service.observe({ control: false })).rejects.toThrow(
      "macOS account credentials are required",
    );
    const password = "mac-account-password";
    const observed = await service.observe({
      control: false,
      credentials: { username: "operator", password },
    });
    expect(observed).toMatchObject({ auth: "ard-account", control: false });
    expect(observed).not.toHaveProperty("vncPassword");
    expect(observed.wsPath).toMatch(/^\/desktop\/observe\?token=[a-f0-9]{48}$/u);
    expect(observed.wsPath).not.toContain("operator");
    expect(observed.wsPath).not.toContain(password);
    expect(isSecretValueRegisteredForRedaction(password)).toBe(true);

    await expect(
      inspectHostDesktop({ config: { enabled: true, port }, platform: "darwin" }),
    ).resolves.toMatchObject({
      status: { state: "attached", security: "ARD" },
      detail: `attached (127.0.0.1:${port}, security: ARD)`,
    });
  });

  it.each(["available", "absent", "failed"] as const)(
    "projects authenticated managed audio without exposing private diagnostics (%s)",
    async (mode) => {
      unreachable();
      const reason =
        mode === "failed" ? "native stderr /private/audio/path synthetic-secret" : undefined;
      const start = vi.fn(async () => {
        throw new Error("capture must wait for user input");
      });
      const managed = fakeManagedDesktop(
        undefined,
        mode === "available"
          ? { resolveAudio: () => ({ start }) }
          : { audioUnavailableReason: reason },
      );
      const { service } = managedService(managed.managed);
      const requester = { connId: "setup-diagnostic-viewer", isCurrent: () => true };
      const observed = await service.observe({ control: mode === "available", requester });
      assert(observed.auth === "vnc-password");
      if (mode === "available") {
        expect(observed.audio).toMatchObject({
          encoding: "pcm-s16le",
          sampleRate: 48000,
          channels: 2,
        });
        expect(observed.audio?.wsPath).toMatch(/^\/desktop\/audio\?token=/u);
        expect(observed.preauthenticated).toBe(true);
        expect(observed.vncPassword).toBeUndefined();
      } else {
        expect(observed.audio).toBeUndefined();
        expect(observed.audioUnavailableReason).toBe(reason ? "setup-unavailable" : undefined);
      }
      expect(JSON.stringify(observed)).not.toMatch(
        /native stderr|private\/audio|synthetic-secret/u,
      );
      expect(start).not.toHaveBeenCalled();
      expect(await releaseDesktopObserverToken(observed.wsPath, requester)).toBe(true);
      expect(start).not.toHaveBeenCalled();
    },
  );

  it("keeps computer activity alive after all eight observers detach, then expires after release", async () => {
    vi.useFakeTimers();
    unreachable();
    const managed = fakeManagedDesktop();
    const { service, registry } = managedService(managed.managed);
    const computer = await service.acquireComputer({ onStop });
    expect(computer.env.DISPLAY).toBe(":99");
    await service.observe({ control: false });
    const observers = Array.from({ length: 8 }, () =>
      registry.attachObserver("host", {
        control: false,
        ownerEpoch: 0,
        close: vi.fn(),
      }),
    );
    expect(observers.every(Boolean)).toBe(true);
    for (const observer of observers) {
      observer?.release();
    }
    await vi.advanceTimersByTimeAsync(120_000);
    expect(managed.stop).not.toHaveBeenCalled();
    expect(computer.isCurrent()).toBe(true);
    computer.release();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(managed.stop).toHaveBeenCalled();
    expect(computer.isCurrent()).toBe(false);
  });

  it("enables, reconfigures, and re-enables host desktop without reviving old viewers or tickets", async () => {
    const firstPort = await listenRfb({ securityTypes: [2] });
    const secondPort = await listenRfb({ securityTypes: [2] });
    let config: DesktopHostConfig = { enabled: false, port: firstPort };
    const { service, registry } = hostService(() => config);
    const requester = { connId: "host-viewer", isCurrent: () => true };
    await expect(service.status()).resolves.toEqual({
      enabled: false,
      state: "disabled",
      port: firstPort,
    });
    await expect(service.observe({ control: false })).rejects.toThrow("host desktop is disabled");

    config = { ...config, enabled: true };
    const first = await service.observe({ control: true, requester });
    const closeFirst = vi.fn();
    expect(
      registry.attachObserver("host", { control: true, ownerEpoch: 0, close: closeFirst }),
    ).toBeDefined();

    config = { ...config, port: secondPort };
    await service.reconcileRuntimePolicy();
    expect(closeFirst).toHaveBeenCalledOnce();
    await expect(releaseDesktopObserverToken(first.wsPath, requester)).resolves.toBe(false);
    const second = await service.observe({ control: false, requester });
    await expect(service.status()).resolves.toMatchObject({ state: "attached", port: secondPort });
    const closeSecond = vi.fn();
    expect(
      registry.attachObserver("host", { control: false, ownerEpoch: 1, close: closeSecond }),
    ).toBeDefined();

    config = { ...config, enabled: false };
    await service.reconcileRuntimePolicy();
    expect(closeSecond).toHaveBeenCalledOnce();
    await expect(service.acquireComputer({ onStop })).rejects.toThrow("host desktop is disabled");

    config = { ...config, enabled: true };
    const third = await service.observe({ control: false, requester });
    expect(third.auth).toBe("vnc-password");
    await expect(releaseDesktopObserverToken(second.wsPath, requester)).resolves.toBe(false);
    expect(
      registry.attachObserver("host", { control: true, ownerEpoch: 1, close: vi.fn() }),
    ).toBeUndefined();
    await expect(releaseDesktopObserverToken(third.wsPath, requester)).resolves.toBe(true);
  });

  it.each(["disable", "reconfigure"])("retires managed computer holds on %s", async (change) => {
    unreachable();
    const managed = fakeManagedDesktop();
    let config: DesktopHostConfig = { enabled: true, managed: true };
    const { service, registry } = managedService(managed.managed, () => config);
    const stopped = vi.fn(onStop);
    const computer = await service.acquireComputer({ onStop: stopped });
    expect(computer.isCurrent()).toBe(true);

    config = change === "disable" ? { ...config, enabled: false } : { ...config, port: 46_002 };
    expect(computer.isCurrent()).toBe(false);
    await service.reconcileRuntimePolicy();
    expect(stopped).toHaveBeenCalledOnce();
    expect(managed.stop).toHaveBeenCalled();
    expect(registry.hasActivity("host", 0)).toBe(false);
  });

  it.each(["probe", "startup"] as const)(
    "joins disable during managed desktop %s without leaving a live desktop",
    async (boundary) => {
      const entered = createDeferred();
      const admission = createDeferred();
      vi.spyOn(rfbProbe, "probeRfbServer").mockImplementation(async () => {
        if (boundary === "probe") {
          entered.resolve();
          await admission.promise;
        }
        return { kind: "unreachable" };
      });
      const managed = fakeManagedDesktop();
      let liveDesktop = false;
      if (boundary === "startup") {
        managed.acquire.mockImplementation(async () => {
          entered.resolve();
          await admission.promise;
          liveDesktop = true;
          return managedAttachment;
        });
        managed.stop.mockImplementation(async () => {
          liveDesktop = false;
        });
      }
      let config: DesktopHostConfig = { enabled: true, managed: true };
      const { service } = managedService(managed.managed, () => config);
      const observed = expect(service.observe({ control: false })).rejects.toThrow(
        "Desktop session stopped before connecting",
      );
      await entered.promise;
      config = { ...config, enabled: false };
      const reconciled = service.reconcileRuntimePolicy();
      admission.resolve();
      await Promise.all([observed, reconciled]);
      if (boundary === "probe") {
        expect(managed.acquire).not.toHaveBeenCalled();
        await expect(service.status()).resolves.toMatchObject({ state: "disabled" });
      }
      expect(liveDesktop).toBe(false);
    },
  );

  it("reports managed mode as Linux-only on other platforms", async () => {
    unreachable();
    const managed = fakeManagedDesktop();
    const options = {
      config: { enabled: true, managed: true },
      platform: "darwin" as const,
      managedDesktop: managed.managed,
    };
    const source = createHostDesktopSource(options);
    await expect(source.acquire()).rejects.toThrow(
      "desktop.host.managed is available only on Linux",
    );
    await expect(inspectHostDesktop(options)).resolves.toMatchObject({
      status: { state: "unavailable" },
      detail: expect.stringContaining("available only on Linux"),
    });
  });

  it.each([false, true])(
    "reports only known managed lifecycle state (runtime=%s)",
    async (running) => {
      unreachable();
      const managed = running
        ? fakeManagedDesktop({ state: "running", display: 99, port: 46_001 })
        : undefined;
      await expect(
        inspectHostDesktop({
          config: { enabled: true, managed: true },
          platform: "linux",
          managedDesktop: managed?.managed,
        }),
      ).resolves.toEqual({
        status: {
          enabled: true,
          state: "managed",
          managedState: running ? "running" : "unknown",
          port: running ? 46_001 : 5900,
          ...(running ? { display: 99, security: "VncAuth" } : {}),
        },
        detail: running
          ? "managed (running, display :99, port 46001, security: VncAuth)"
          : "managed (configured; runtime state is available from the running Gateway status)",
      });
    },
  );
});

it("retakes only its host controller and rejects replay after human control resumes", async () => {
  unreachable();
  const managed = fakeManagedDesktop();
  const { service, registry } = managedService(managed.managed);
  await service.observe({ control: false });
  const close = vi.fn();
  registry.attachObserver("host", { ownerEpoch: 0, control: true, close });
  expect(() => service.assertComputerInputAllowed()).toThrow("Computer input paused");
  service.takeControl("takeover-1");
  expect(close).toHaveBeenCalledWith(4000, "control-taken:Agent");
  expect(() => service.assertComputerInputAllowed()).not.toThrow();
  const replacement = vi.fn();
  registry.attachObserver("host", { ownerEpoch: 0, control: true, close: replacement });
  expect(() => service.takeControl("takeover-1")).toThrow("Computer input paused");
  expect(replacement).not.toHaveBeenCalled();
});

it("takes control without opening a viewer and ignores an idle superseded viewer owner", async () => {
  unreachable();
  let config: DesktopHostConfig = { enabled: true, managed: true };
  const managed = fakeManagedDesktop();
  const { service } = managedService(managed.managed, () => config);
  expect(() => service.takeControl("before-viewer")).not.toThrow();
  expect(managed.acquire).not.toHaveBeenCalled();
  await service.observe({ control: false });
  config = { ...config, port: 5901 };
  expect(() => service.takeControl("after-reconfigure")).not.toThrow();
  config = { enabled: false };
  expect(() => service.takeControl("disabled")).toThrow("Gateway host desktop is disabled");
});

describe("provider-owned Gateway desktop", () => {
  it.each(["token replacement", "device revocation"])(
    "stops native capture on %s after the observing RPC ends",
    async (reason) => {
      const context = {};
      const registry = createDesktopSessionRegistry();
      cleanups.push(() => registry.stopAll());
      unreachable().mockResolvedValue({ kind: "unreachable", connectionRefused: true });
      const connection = new AbortController();
      const admitted = vi.fn(() => true);
      const grant = captureGatewayDeviceRevocation(
        context,
        { deviceId: "viewer" },
        admitted,
        connection.signal,
      );
      const client = {
        socket: { close: vi.fn() },
        connId: "native-host",
        connectionSignal: connection.signal,
        connect: {
          minProtocol: 1,
          maxProtocol: 1,
          client: {
            id: GATEWAY_CLIENT_IDS.CONTROL_UI,
            version: "test",
            platform: "test",
            mode: "webchat" as const,
          },
        },
      };
      const requester = resolveDesktopObserveRequester({
        client,
        hasCurrentClientAuthority: grant.isCurrent,
      });
      const stopped = createDeferred();
      const openComputer = vi.fn(
        async (_request: { signal: AbortSignal; assertCurrent(): void }) => ({
          snapshot: vi.fn(),
          act: vi.fn(),
          close: async () => stopped.resolve(),
        }),
      );
      const service = createHostDesktopService({
        getConfig: () => ({ enabled: true, native: true }),
        registry,
        openComputer,
      });
      await service.observe({ control: true, requester });
      grant.release();
      admitted.mockClear();
      const session = openComputer.mock.calls[0]![0];
      session.assertCurrent();
      expect(admitted).not.toHaveBeenCalled();
      if (reason === "token replacement") {
        invalidateGatewayPolicyClient(client, {
          code: 1008,
          reason: "superseded",
          message: "reconnect",
          revokeSource: false,
        });
      } else {
        invalidateGatewayDeviceRevocation(context, "viewer");
      }
      expect(admitted).not.toHaveBeenCalled();
      expect(connection.signal.aborted).toBe(false);
      expect(session.signal.aborted).toBe(true);
      await stopped.promise;
    },
  );

  it("opens a paired-native stream only after the implicit VNC server is absent", async () => {
    const registry = createDesktopSessionRegistry();
    cleanups.push(() => registry.stopAll());
    const probe = unreachable().mockResolvedValue({ kind: "unreachable", connectionRefused: true });
    const close = vi.fn(async () => {});
    const openComputer = vi.fn(async () => ({
      snapshot: async () => ({
        format: "png" as const,
        base64: "aGk=",
        width: 100,
        height: 50,
        displayFrameId: "frame",
        referenceWidth: 1600,
      }),
      act: async () => ({ ok: true }),
      close,
    }));
    const service = createHostDesktopService({
      getConfig: () => ({ enabled: true, native: true }),
      registry,
      openComputer,
    });
    const requester = { connId: "paired-native-host", isCurrent: () => true };
    const observed = await service.observe({ control: false, requester });
    expect(observed).toMatchObject({
      transport: "rfb",
      auth: "none",
      preauthenticated: true,
      control: false,
    });
    expect(openComputer).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
    expect(await releaseDesktopObserverToken(observed.wsPath, requester)).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["active", "lingering"] as const)(
    "replaces the native registry owner before selecting VNC from %s observation",
    async (phase) => {
      vi.useFakeTimers();
      const registry = createDesktopSessionRegistry();
      cleanups.push(() => registry.stopAll());
      const probe = unreachable().mockResolvedValue({
        kind: "unreachable",
        connectionRefused: true,
      });
      const close = vi.fn(async () => {});
      const openComputer = vi.fn(async () => ({ snapshot: vi.fn(), act: vi.fn(), close }));
      const service = createHostDesktopService({
        getConfig: () => ({ enabled: true, native: true }),
        registry,
        openComputer,
      });
      const requester = { connId: "native-to-vnc", isCurrent: () => true };
      const first = await service.observe({ control: false, requester });
      expect(first).toMatchObject({ auth: "none", preauthenticated: true });
      const closeObserver = vi.fn();
      const observer = registry.attachObserver("host", {
        control: false,
        ownerEpoch: 0,
        close: closeObserver,
      });
      expect(observer).toBeDefined();
      if (phase === "lingering") {
        observer?.release();
        expect(await releaseDesktopObserverToken(first.wsPath, requester)).toBe(true);
        await vi.advanceTimersByTimeAsync(30_000);
      }
      const port = await listenRfb({ securityTypes: [2] });
      probe.mockRestore();
      const realProbe = rfbProbe.probeRfbServer;
      const replacementProbe = vi
        .spyOn(rfbProbe, "probeRfbServer")
        .mockImplementation((request) => realProbe({ ...request, port }));
      const second = await service.observe({ control: false, requester });
      expect(second).toMatchObject({ auth: "vnc-password", control: false });
      expect(second).not.toHaveProperty("preauthenticated");
      expect(openComputer).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(closeObserver).toHaveBeenCalledTimes(phase === "active" ? 1 : 0);
      expect(await releaseDesktopObserverToken(first.wsPath, requester)).toBe(false);
      const currentObserver = registry.attachObserver("host", {
        control: false,
        ownerEpoch: 1,
        close: vi.fn(),
      });
      expect(currentObserver).toBeDefined();
      currentObserver?.release();
      expect(await releaseDesktopObserverToken(second.wsPath, requester)).toBe(true);
      expect(replacementProbe).toHaveBeenCalledTimes(2);
    },
  );

  it("keeps an existing implicit VNC server ahead of a configured native provider", async () => {
    const registry = createDesktopSessionRegistry();
    cleanups.push(() => registry.stopAll());
    const port = await listenRfb({ securityTypes: [2] });
    const runProbe = rfbProbe.probeRfbServer;
    const probe = vi
      .spyOn(rfbProbe, "probeRfbServer")
      .mockImplementation((request) => runProbe({ ...request, port }));
    const openComputer = vi.fn(async () => {
      throw new Error("native must not replace existing VNC");
    });
    const service = createHostDesktopService({
      getConfig: () => ({ enabled: true, native: true }),
      registry,
      openComputer,
      computerStatus: async () => ({ configured: true, available: true }),
    });
    expect(await service.inspectSetup()).toEqual({ state: "ready" });
    expect(await service.status()).toMatchObject({
      state: "attached",
      security: "VncAuth",
      port: 5900,
    });
    expect(await service.observe({ control: false })).toMatchObject({ auth: "vnc-password" });
    expect(openComputer).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it.each([
    { kind: "unreachable" as const },
    { kind: "timeout" as const },
    { kind: "not-rfb" as const, banner: "HTTP/1.1 200" },
    { kind: "auth-rejected" as const, reason: "denied" },
    { kind: "rfb" as const, securityTypes: [1] },
    { kind: "rfb" as const, securityTypes: [19] },
  ])("does not select native after an ambiguous or refused VNC probe ($kind)", async (result) => {
    const registry = createDesktopSessionRegistry();
    cleanups.push(() => registry.stopAll());
    const probe = vi.spyOn(rfbProbe, "probeRfbServer").mockResolvedValue(result);
    const openComputer = vi.fn(async () => {
      throw new Error("native must not bypass VNC refusal");
    });
    const service = createHostDesktopService({
      getConfig: () => ({ enabled: true, native: true }),
      registry,
      openComputer,
    });
    expect(await service.inspectSetup()).toMatchObject({
      state:
        result.kind === "unreachable" || result.kind === "timeout" ? "needs-server" : "unsupported",
    });
    expect(await service.status()).toMatchObject({ state: "unavailable" });
    await expect(service.observe({ control: false })).rejects.toThrow(
      /unavailable|non-VNC|authentication failed|unauthenticated|not supported/,
    );
    expect(openComputer).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("preserves explicit external VNC configuration and never falls back after provider failure", async () => {
    const registry = createDesktopSessionRegistry();
    cleanups.push(() => registry.stopAll());
    const probe = unreachable();
    const openComputer = vi.fn(async () => {
      throw new Error("provider unavailable");
    });
    let config: DesktopHostConfig = { enabled: true, port: 5999 };
    const service = createHostDesktopService({ getConfig: () => config, registry, openComputer });
    await expect(service.observe({ control: false })).rejects.toThrow("unavailable at");
    expect(openComputer).not.toHaveBeenCalled();
    config = { enabled: true };
    probe.mockResolvedValue({ kind: "unreachable", connectionRefused: true });
    await expect(service.observe({ control: false })).rejects.toThrow("unavailable at");
    expect(openComputer).not.toHaveBeenCalled();
    config = { enabled: true, native: true };
    probe.mockClear();
    probe.mockResolvedValue({ kind: "unreachable", connectionRefused: true });
    await expect(service.observe({ control: false })).rejects.toThrow("provider unavailable");
    expect(probe).toHaveBeenCalledOnce();
  });
});

it("only reports unprobed native sharing for an opted-in, refused implicit VNC port", async () => {
  const probe = unreachable().mockResolvedValue({ kind: "unreachable", connectionRefused: true });
  const inspect = (config: Omit<DesktopHostConfig, "enabled">) =>
    inspectHostDesktop({ config: { enabled: true, ...config } });
  expect((await inspect({ native: true })).status).toEqual({
    enabled: true,
    state: "unprobed",
    security: "paired-native",
  });
  expect((await inspect({})).unavailableReason).toBe("not-listening");
  expect((await inspect({ native: true, port: 5900 })).unavailableReason).toBe("not-listening");
  probe.mockResolvedValue({ kind: "timeout" });
  expect((await inspect({ native: true })).status).toMatchObject({
    state: "unavailable",
    port: 5900,
  });
  probe.mockResolvedValue({ kind: "rfb", securityTypes: [2] });
  expect((await inspect({ native: true })).status).toMatchObject({
    state: "attached",
    security: "VncAuth",
    port: 5900,
  });
  expect(probe).toHaveBeenCalledTimes(5);
});

it("projects native setup eligibility passively without starting capture or granting access", async () => {
  const registry = createDesktopSessionRegistry();
  cleanups.push(() => registry.stopAll());
  const probe = unreachable().mockResolvedValue({ kind: "unreachable", connectionRefused: true });
  const readiness: { available: boolean; error?: string } = { available: false };
  let config: DesktopHostConfig = { enabled: false, native: true };
  const computerStatus = vi.fn(async (_options?: { probe?: boolean }) => ({
    configured: true,
    available: readiness.available,
    error: readiness.error,
  }));
  const openComputer = vi.fn(async () => {
    throw new Error("Setup must not open capture");
  });
  const service = createHostDesktopService({
    getConfig: () => config,
    registry,
    openComputer,
    computerStatus,
  });
  expect(await service.inspectSetup()).toEqual({ state: "ready", transport: "native" });
  readiness.error = "Enable the configured computer provider in its interactive desktop session";
  expect(await service.inspectSetup()).toEqual({
    state: "unsupported",
    transport: "native",
    detail: readiness.error,
  });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(openComputer).not.toHaveBeenCalled();
  await expect(service.observe({ control: false })).rejects.toThrow("disabled");
  config = { enabled: true, native: true };
  expect(await service.status()).toEqual({
    enabled: true,
    state: "unavailable",
    security: "paired-native",
  });
  delete readiness.error;
  expect(await service.status()).toEqual({
    enabled: true,
    state: "unprobed",
    security: "paired-native",
  });
  readiness.available = true;
  expect(await service.status()).toEqual({
    enabled: true,
    state: "attached",
    security: "paired-native",
  });
  expect(computerStatus.mock.calls.every(([options]) => options?.probe === false)).toBe(true);
  expect(openComputer).not.toHaveBeenCalled();
});

it("retains implicit external VNC when no native provider is configured", async () => {
  const registry = createDesktopSessionRegistry();
  cleanups.push(() => registry.stopAll());
  const probe = vi
    .spyOn(rfbProbe, "probeRfbServer")
    .mockResolvedValue({ kind: "rfb", securityTypes: [2] });
  const openComputer = vi.fn(async () => {
    throw new Error("No native provider configured");
  });
  const computerStatus = vi.fn(async (_options?: { probe?: boolean }) => ({
    configured: false,
    available: false,
  }));
  const service = createHostDesktopService({
    getConfig: () => ({ enabled: true, native: true }),
    registry,
    openComputer,
    computerStatus,
  });
  const observed = await service.observe({ control: false });
  expect(observed).toMatchObject({ auth: "vnc-password", control: false });
  expect(observed).not.toHaveProperty("preauthenticated");
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({ host: "127.0.0.1", port: 5900 }));
  expect(openComputer).not.toHaveBeenCalled();
  expect(computerStatus).not.toHaveBeenCalled();
  probe.mockResolvedValue({ kind: "unreachable", connectionRefused: true });
  const detail = "Enable a supported computer provider on the Gateway host";
  expect(await service.status()).toEqual({
    enabled: true,
    state: "unavailable",
    security: "paired-native",
  });
  expect(await service.inspectSetup()).toEqual({
    state: "unsupported",
    transport: "native",
    detail: expect.stringContaining(detail),
  });
  await expect(service.observe({ control: false })).rejects.toThrow(detail);
  expect(openComputer).not.toHaveBeenCalled();
});
