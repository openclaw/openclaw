import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPairedComputerUseAvailabilityForSurface } from "../../agents/computer-use-node-capabilities.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import * as memory from "../../infra/host-memory.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { computerHandlers } from "../server-methods/computer.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "../server/ws-connection/authenticated-request-dispatch.test-support.js";
import * as consent from "./computer-consent.js";
import { startComputerHostProcess, type ComputerHostProcess } from "./computer-process.js";
import { ComputerHostFinalizationError } from "./computer-protocol.js";
import { createComputerRegistry } from "./computer-registry.test-support.js";
import { createGatewayComputerService, type GatewayComputerService } from "./computer-service.js";
import { computerCapabilities, observeSettlement, whileHeld } from "./computer.test-support.js";
import type { HostDesktopService } from "./host-source.js";
import * as mac from "./mac-gateway-desktop.js";
import { scheduleMacGatewayMaintenance } from "./mac-gateway-maintenance.js";
import type { DesktopComputerLease } from "./managed-linux.js";

vi.mock("./computer-process.js", () => ({ startComputerHostProcess: vi.fn() }));

const logicalId = "123e4567-e89b-42d3-a456-426614174000";
const screenshot = { format: "png", base64: "cGl4ZWxz" };
const startHost = vi.mocked(startComputerHostProcess);
const cleanups: Array<() => Promise<void>> = [];

function delayReadiness() {
  const started = createDeferredCore();
  const ready = createDeferredCore();
  const startProcess = startHost.getMockImplementation()!;
  const close = vi.fn<ComputerHostProcess["close"]>();
  startHost.mockImplementationOnce((options) => {
    const child = startProcess(options);
    close.mockImplementation((execution) => child.close(execution));
    started.resolve();
    return { ...child, close, ready: ready.promise.then(() => child.ready) };
  });
  return { started: started.promise, ready, close };
}

let f: ReturnType<typeof createFixture>;
beforeEach(() => {
  startHost.mockReset();
  f = createFixture();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function createFixture() {
  const config: OpenClawConfig = {
    desktop: { host: { enabled: true, managed: true } },
    plugins: { entries: { fixture: { enabled: true } } },
  };
  const snapshot = vi.fn(async (_paramsJSON?: string | null) => JSON.stringify(screenshot));
  const act = vi.fn(async (_paramsJSON?: string | null) => JSON.stringify({ ok: true }));
  const physicalClose = vi.fn(async (_reason: string) => {});
  const openExecution = vi.fn(async (_context: { executionId: string }) => ({
    snapshot,
    act,
    close: physicalClose,
  }));
  let generation = 0;
  const capabilities = () =>
    computerCapabilities({
      id: "fixture",
      label: "Fixture computer",
      generation: `generation-${generation}`,
    });
  const registry = createComputerRegistry(
    {
      id: "fixture",
      label: "Fixture computer",
      capabilities,
      isAvailable: () => true,
      openExecution,
    },
    { pluginName: "Fixture" },
  );
  const leases: Array<
    DesktopComputerLease & { valid: boolean; release: ReturnType<typeof vi.fn<() => void>> }
  > = [];
  const stops: Array<() => Promise<void>> = [];
  const desktop: HostDesktopService = {
    assertAvailable: vi.fn(),
    assertComputerInputAllowed: vi.fn(),
    takeControl: vi.fn(),
    reconcileRuntimePolicy: async () => {},
    observe: async () => {
      throw new Error("Computer control must not acquire an observer token");
    },
    status: async () => {
      throw new Error("Computer control must acquire its own lease");
    },
    acquireComputer: async (request) => {
      const lease = {
        env: {
          PATH: process.env.PATH,
          DISPLAY: ":99",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
        },
        valid: true,
        isCurrent: () => lease.valid,
        release: vi.fn(() => {
          lease.valid = false;
        }),
      };
      leases.push(lease);
      stops.push(() => request.onStop());
      return lease;
    },
  };
  const command = (name: string) =>
    registry.nodeHostCommands.find((entry) => entry.command.command === name)!.command;
  const children: ComputerHostProcess[] = [];
  startHost.mockImplementation((options) => {
    options.assertCurrent();
    generation += 1;
    let active = true;
    const child: ComputerHostProcess = {
      ready: Promise.resolve(capabilities()),
      isCurrent: () => active,
      invoke: async (request) => {
        request.assertCurrent();
        return JSON.parse(await command(request.command).handle(JSON.stringify(request.params)));
      },
      close: vi.fn(async (execution?: { executionId: string; reason: string }) => {
        active = false;
        if (execution) {
          await command("computer.act").handle(
            JSON.stringify({ ...execution, action: "__close_execution" }),
          );
        }
        await registry.nodeHostCommands
          .find((entry) => entry.command.onDisconnect)
          ?.command.onDisconnect?.();
      }),
    };
    children.push(child);
    return child;
  });
  const service = createGatewayComputerService({
    getConfig: () => config,
    getPluginRegistry: () => registry,
    hostDesktopService: desktop,
  });
  cleanups.push(async () => {
    physicalClose.mockResolvedValue();
    await service.close();
  });
  const request = (overrides: Partial<Parameters<GatewayComputerService["invoke"]>[0]> = {}) => ({
    command: "screen.snapshot" as const,
    params: { executionId: logicalId },
    generation: `generation-${generation}`,
    owner: "session-a",
    assertCurrent: () => {},
    idempotencyKey: "observe-1",
    ...overrides,
  });
  const click = (idempotencyKey: string) =>
    request({
      command: "computer.act",
      params: { executionId: logicalId, action: "left_click", x: 1, y: 2 },
      idempotencyKey,
    });
  const closeRequest = (reason?: string) =>
    request({
      command: "computer.act",
      params: {
        executionId: logicalId,
        action: "__close_execution",
        ...(reason ? { reason } : {}),
      },
    });
  const mocks = { start: startHost, snapshot, act, open: openExecution, close: physicalClose };
  const calls = (expected: Partial<Record<keyof typeof mocks | "release" | "leases", number>>) =>
    expect({
      ...Object.fromEntries(
        Object.entries(mocks).map(([key, mock]) => [key, mock.mock.calls.length]),
      ),
      release: leases[0]?.release.mock.calls.length,
      leases: leases.length,
    }).toMatchObject(expected);
  return {
    calls,
    service,
    config,
    registry,
    desktop,
    snapshot,
    act,
    openExecution,
    physicalClose,
    children,
    leases,
    stops,
    request,
    click,
    closeRequest,
    declared: () => service.status({ probe: false }),
    holdCleanup: () => {
      const gate = createDeferredCore();
      physicalClose.mockImplementationOnce(() => gate.promise);
      return gate;
    },
    invoke: (overrides?: Parameters<typeof request>[0]) => service.invoke(request(overrides)),
  };
}

async function expectCleanupHeld<T>(
  gate: ReturnType<typeof createDeferredCore<void>>,
  pending: Promise<T>,
  check: () => void | Promise<void>,
  close: (...args: never[]) => Promise<void> = f.physicalClose,
  count = 1,
) {
  const observed = observeSettlement(pending);
  await whileHeld(gate, async () => {
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(count));
    await check();
    expect(close).toHaveBeenCalledTimes(count);
    expect(observed.settled).not.toHaveBeenCalled();
  });
  return await pending;
}

describe("Gateway computer service", () => {
  it("retires the managed worker and rejects stale actions when a selected desktop is turned off", async () => {
    f.config.desktop!.computer = logicalId;
    expect((await f.service.status()).available).toBe(true);
    await f.invoke();
    f.calls({ leases: 1, start: 1, snapshot: 1 });
    f.config.desktop!.computer = "off";
    await f.service.reconcileRuntimePolicy();
    expect(f.children[0]?.close).toHaveBeenCalledOnce();
    f.calls({ release: 1, close: 1 });
    await expect(f.service.invoke(f.click("stale"))).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
    expect((await f.service.status()).available).toBe(false);
    f.calls({ leases: 1, start: 1, act: 0 });
  });

  it("keeps a saved Gateway choice configured under a managed override without a provider", async () => {
    f.registry.nodeHostCommands.length = 0;
    expect(await f.declared()).toEqual({ configured: false, available: false });
    f.config.desktop!.computer = logicalId;
    const unavailable = { configured: true, available: false };
    expect(await f.declared()).toEqual(unavailable);
    expect(await f.service.status()).toEqual(unavailable);
    f.calls({ leases: 0, start: 0 });
  });

  it("does not acquire a managed lease on startup with explicit Off", async () => {
    f.config.desktop!.computer = "off";
    const off = { configured: true, available: false, error: expect.stringContaining("off") };
    expect(await f.service.status()).toMatchObject(off);
    expect(await f.declared()).toMatchObject(off);
    f.calls({ leases: 0, start: 0 });
  });

  it("reads declared and recorded capabilities without starting or waiting for a computer", async () => {
    const cold = await f.declared();
    expect(cold).toMatchObject({
      configured: true,
      available: false,
      computerUse: { provider: { generation: "generation-0" } },
    });
    f.calls({ start: 0, leases: 0 });

    const delayed = delayReadiness();
    const probing = f.service.status({ probe: true });
    await whileHeld(delayed.ready, async () => {
      await delayed.started;
      expect(await f.declared()).toEqual(cold);
    });
    const live = await probing;
    expect(live).toMatchObject({
      available: true,
      computerUse: { provider: { generation: "generation-1" } },
    });
    expect(await f.declared()).toEqual(live);
    f.leases[0]!.valid = false;
    expect(await f.declared()).toMatchObject({
      available: false,
      computerUse: cold.computerUse,
    });
    f.calls({ start: 1, release: 0 });
  });

  it("does not renew or restart an idle computer when reading its status", async () => {
    vi.useFakeTimers();
    try {
      const live = await f.service.status();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await f.declared()).toEqual(live);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await f.declared()).toMatchObject({
        configured: true,
        available: false,
        computerUse: { actions: ["screenshot", "left_click"] },
      });
      f.calls({ start: 1, release: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps native readiness authoritative when an unprepared declaration fails", async () => {
    const entry = f.registry.nodeHostCommands.find((candidate) => candidate.command.computerUse)!;
    entry.command.computerUse = () => {
      throw new Error("Declaration needs a native desktop");
    };
    expect(await f.declared()).toMatchObject({
      configured: true,
      available: false,
      error: "Declaration needs a native desktop",
    });
    expect(startComputerHostProcess).not.toHaveBeenCalled();
    expect(await f.service.status({ probe: true })).toMatchObject({ available: true });
    expect(await f.declared()).toMatchObject({ available: true });
  });

  it("invalidates declared capabilities on provider replacement and disablement", async () => {
    const entry = f.registry.nodeHostCommands.find((candidate) => candidate.command.computerUse)!;
    const descriptor = (await f.declared()).computerUse!;
    const computerUse = vi.fn(() => ({ ...descriptor, actions: ["screenshot", "list_windows"] }));
    entry.command = { ...entry.command, computerUse };
    expect((await f.declared()).computerUse?.actions).toContain("list_windows");
    await f.declared();
    expect(computerUse).toHaveBeenCalledOnce();
    f.config.plugins!.entries!.fixture!.enabled = false;
    expect(await f.declared()).toEqual({ configured: false, available: false });
    f.config.plugins!.entries!.fixture!.enabled = true;
    expect((await f.declared()).computerUse?.actions).toContain("list_windows");
    expect(computerUse).toHaveBeenCalledTimes(2);
    expect(startComputerHostProcess).not.toHaveBeenCalled();
  });

  it.each(["native target", "managed target", "desktop", "helper"] as const)(
    "fences stale %s input and joins cleanup before concurrent discovery",
    async (source) => {
      const initiallyManaged = source !== "native target";
      f.config.desktop!.host!.enabled = initiallyManaged;
      const original = await f.service.status();
      expect(original.available).toBe(true);
      await f.invoke();
      const originalGeneration = original.computerUse!.provider.generation;

      if (source === "desktop") {
        f.leases[0]!.valid = false;
      } else if (source === "helper") {
        vi.spyOn(f.children[0]!, "isCurrent").mockReturnValue(false);
      } else {
        f.config.desktop!.host!.enabled = !initiallyManaged;
      }
      await expect(
        f.service.invoke({ ...f.click("stale-target-click"), generation: originalGeneration }),
      ).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
      f.calls({ act: 0, start: 1 });

      const cleanup = f.holdCleanup();
      const discovery = Promise.all([f.service.status(), f.service.status(), f.service.status()]);
      const results = await expectCleanupHeld(cleanup, discovery, () => {
        f.calls({ start: 1, leases: initiallyManaged ? 1 : 0 });
        if (initiallyManaged) {
          expect(f.leases[0]!.release).not.toHaveBeenCalled();
        }
      });

      expect(results.every((result) => result.available)).toBe(true);
      const generations = results.map((result) => result.computerUse?.provider.generation);
      expect(new Set(generations).size).toBe(1);
      expect(generations[0]).not.toBe(originalGeneration);
      expect(startComputerHostProcess).toHaveBeenCalledTimes(2);
      const nextEnvironment = startHost.mock.calls[1]![0].env;
      expect(nextEnvironment).toBe(
        source === "managed target" ? process.env : f.leases.at(-1)!.env,
      );
      if (initiallyManaged) {
        expect(f.leases[0]!.release).toHaveBeenCalledOnce();
      }
      await expect(f.invoke({ generation: originalGeneration })).rejects.toThrow(
        "COMPUTER_STALE_OBSERVATION",
      );
      f.calls({ act: 0, snapshot: 1, open: 1 });
    },
  );

  function selectInteractive() {
    const plugin = f.registry.plugins[0]!;
    plugin.id = "cua-computer";
    for (const entry of f.registry.nodeHostCommands) {
      entry.pluginId = plugin.id;
    }
    f.config.plugins = { entries: { [plugin.id]: { enabled: true } } };
    f.config.desktop = { computer: logicalId };
  }

  it("skips redundant identity lookups for manual and read-only profiles but checks cleanup live", async () => {
    selectInteractive();
    f.config.desktop = undefined;
    using stored = vi
      .spyOn(consent, "hasStoredComputerConsent")
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    const actions = async () =>
      (await f.service.status({ probe: false, includeDesktop: true })).desktop?.actions;
    expect(await actions()).toEqual(["setup", "off"]);
    f.config.desktop = { computer: "off" };
    await withEnvAsync({ OPENCLAW_CONFIG_READONLY: "1" }, async () => {
      expect(await actions()).toEqual([]);
      expect(
        (await f.service.status({ probe: false, includeDesktop: true })).desktop?.approval,
      ).toBe("unknown");
    });
    expect(stored).not.toHaveBeenCalled();
    expect(await actions()).toEqual(["setup", "off"]);
    expect(await actions()).toEqual(["setup"]);
    expect(stored).toHaveBeenCalledTimes(2);
    expect(startHost).not.toHaveBeenCalled();
  });

  it("reuses only the admitted profile while reading the device and cleanup row live", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    const identity = await import("../../infra/device-identity-async.js");
    const paths = await import("../../infra/path-existence.js");
    const state = await import("../../state/openclaw-state-db-readonly.js");
    const path = resolveConfigPath();
    const source = { path, hash: null, config: { desktop: { computer: "off" } } };
    let profile: { target: string } | undefined;
    const service = createGatewayComputerService({
      getConfig: () => source.config,
      getAcceptedSource: () => source,
      getProfile: () => profile,
      getPluginRegistry: () => f.registry,
    });
    using device = vi.spyOn(identity, "loadDeviceIdentityIfPresentAsync").mockResolvedValue({
      deviceId: "fixture",
      publicKeyPem: "",
      privateKeyPem: "",
    });
    using resolve = vi
      .spyOn(paths, "resolveIdentityPathViaExistingAncestor")
      .mockResolvedValue("first");
    using read = vi.spyOn(state, "executeExistingOpenClawStateRead").mockResolvedValue(undefined);
    try {
      for (const target of [undefined, "first", "second", "first"]) {
        profile = target ? { target } : undefined;
        await service.status({ probe: false, includeDesktop: true });
      }
      expect(resolve).toHaveBeenCalledExactlyOnceWith(path);
      expect(device).toHaveBeenCalledTimes(4);
      expect(read).toHaveBeenCalledTimes(4);
      const commands = read.mock.calls.map(([, command, options]) => {
        expect(options?.live).toBe(true);
        return command;
      });
      expect(commands[1]).toEqual(commands[0]);
      expect(commands[2]).not.toEqual(commands[0]);
      expect(commands[3]).toEqual(commands[0]);
    } finally {
      await service.close();
    }
  });

  it("rejects only conflicting late cleanup results for overlapping passive reads", async () => {
    f.config.desktop = { computer: "off" };
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
    const passive = () => f.service.status({ probe: false, includeDesktop: true });
    for (const previous of [false, true]) {
      const entered = createDeferredCore();
      const held = createDeferredCore<boolean>();
      stored.mockImplementationOnce(() => {
        entered.resolve();
        return held.promise;
      });
      const earlier = passive();
      await entered.promise;
      f.service.invalidateDesktopApproval("independent-profile");
      const fresh = await passive();
      expect(fresh.desktop?.actions).not.toContain("off");
      held.resolve(previous);
      if (previous) {
        await expect(earlier).rejects.toThrow("settings changed");
      } else {
        expect(await earlier).toEqual(fresh);
      }
    }
    expect(stored).toHaveBeenCalledTimes(4);
  });

  it("offers only local revocation with an external endpoint and reports uncertain cleanup", async () => {
    selectInteractive();
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
    const status = async () =>
      (await f.service.status({ probe: false, includeDesktop: true })).desktop;
    await withEnvAsync({ OPENCLAW_CUA_DRIVER_ENDPOINT: "fixture" }, async () => {
      expect((await status())?.actions).toEqual(["off"]);
      f.config.desktop = undefined;
      f.config.plugins = undefined;
      expect((await status())?.actions).toEqual([]);
      stored.mockResolvedValueOnce(true);
      expect((await status())?.actions).toEqual(["off"]);
      f.config.desktop = { computer: "off" };
      stored.mockRejectedValueOnce(new Error("private"));
      expect(await status()).toMatchObject({ approval: "unknown", actions: [] });
      expect(await status()).toMatchObject({ approval: "missing", actions: [] });
      await withEnvAsync({ OPENCLAW_CONFIG_READONLY: "1" }, async () => {
        selectInteractive();
        expect((await status())?.actions).toEqual([]);
      });
    });
    expect(startHost).not.toHaveBeenCalled();
  });

  it("reports the selected manual computer without probing or granting bundled access", async () => {
    f.config.desktop = undefined;
    f.registry.plugins[0]!.origin = "config";
    f.config.plugins!.allow = ["fixture"];
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
    const passive = () => f.service.status({ probe: false, includeDesktop: true });
    expect((await passive()).desktop).toMatchObject({
      target: "manual",
      availability: "unknown",
      actions: [],
    });
    f.calls({ start: 0 });
    expect((await f.service.status()).computerUse?.provider.id).toBe("fixture");
    await f.invoke();
    expect(await passive()).toMatchObject({
      configured: true,
      available: true,
      desktop: {
        target: "manual",
        selection: "unset",
        availability: "available",
        approval: "missing",
        actions: [],
      },
    });
    const entry = f.registry.nodeHostCommands.find(
      ({ command }) => command.command === "computer.act",
    )!;
    stored.mockImplementationOnce(async () => {
      entry.command = { ...entry.command };
      return false;
    });
    await expect(passive()).rejects.toThrow("settings changed");
    expect((await passive()).desktop?.availability).toBe("unknown");
    f.config.plugins!.entries!.fixture!.enabled = false;
    expect(await passive()).toMatchObject({
      configured: false,
      available: false,
      desktop: { target: "none", availability: "unavailable", actions: [] },
    });
    f.calls({ start: 1, snapshot: 1, leases: 0 });
  });

  it("drops manual readiness when the worker closes during the saved approval read", async () => {
    f.config.desktop = undefined;
    f.registry.plugins[0]!.origin = "config";
    expect((await f.service.status()).available).toBe(true);
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockImplementation(async () => {
      await f.children[0]!.close();
      return false;
    });
    expect(await f.service.status({ probe: false, includeDesktop: true })).toMatchObject({
      available: false,
      desktop: { target: "manual", availability: "unknown", actions: ["setup"] },
    });
    expect(stored).toHaveBeenCalledOnce();
    f.calls({ start: 1, snapshot: 0 });
  });

  it("keeps live manual availability separate from saved Off and rejects stale source reads", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    f.config.desktop = undefined;
    const path = resolveConfigPath();
    let source = { path, hash: "saved-off", config: { ...f.config, desktop: { computer: "off" } } };
    const service = createGatewayComputerService({
      getConfig: () => f.config,
      getPluginRegistry: () => f.registry,
      getAcceptedSource: () => source,
    });
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
    const passive = () => service.status({ probe: false, includeDesktop: true });
    try {
      expect((await service.status()).available).toBe(true);
      expect(await passive()).toMatchObject({
        available: true,
        desktop: {
          target: "manual",
          selection: "off",
          availability: "available",
          actions: ["setup"],
        },
      });
      stored.mockImplementationOnce(async () => {
        source = { ...source, hash: "next" };
        return false;
      });
      await expect(passive()).rejects.toThrow("settings changed");
      source = { ...source, path: path + ".other" };
      await expect(passive()).rejects.toThrow("profile changed");
      expect(stored).toHaveBeenCalledTimes(2);
      expect(startHost).toHaveBeenCalledOnce();
      expect(f.children[0]?.close).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
  });

  it("does not offer inert setup over a managed desktop with explicit Off", async () => {
    f.config.desktop!.computer = "off";
    using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
    const status = await f.service.status({ probe: false, includeDesktop: true });
    expect(status.desktop).toMatchObject({ selection: "off", target: "none", actions: [] });
    expect(stored).toHaveBeenCalledOnce();
    expect(startHost).not.toHaveBeenCalled();
  });

  it("reports the live worker while a saved provider disablement awaits reload", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    f.config.gateway = { reload: { mode: "off" } };
    const saved = { ...f.config, plugins: { entries: { "cua-computer": { enabled: false } } } };
    const source = { path: resolveConfigPath(), hash: null, config: saved };
    const platform = mockProcessPlatform("darwin");
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
    const service = createGatewayComputerService({
      getConfig: () => f.config,
      getAcceptedSource: () => source,
      getPluginRegistry: () => f.registry,
    });
    const passive = async () =>
      (await service.status({ probe: false, includeDesktop: true })).desktop;
    try {
      const cold = await passive();
      expect((await service.status()).available).toBe(true);
      await service.invoke(f.request());
      const live = await passive();
      await service.invoke(f.click("still-live"));
      f.calls({ start: 1, snapshot: 1, act: 1 });
      expect(live).toMatchObject({
        availability: "available",
        approval: "valid",
        pendingApplication: true,
        actions: expect.arrayContaining(["off"]),
      });
      expect(cold).toMatchObject({ availability: "unknown", pendingApplication: true });
      f.config.plugins = saved.plugins;
      await service.reconcileRuntimePolicy();
      const applied = await passive();
      expect(applied).toMatchObject({ availability: "unavailable", actions: ["setup", "off"] });
      expect(applied).not.toHaveProperty("pendingApplication");
      expect(capture).toHaveBeenCalled();
    } finally {
      platform.mockRestore();
      await service.close();
    }
  });

  it.each([{ enabled: false }, { deny: ["cua-computer"] }, { allow: ["other"] }])(
    "keeps only revocation under plugin policy %j",
    async (policy) => {
      const platform = mockProcessPlatform("darwin");
      using stored = vi.spyOn(consent, "hasStoredComputerConsent").mockResolvedValue(false);
      using capture = vi
        .spyOn(consent, "captureComputerConsent")
        .mockResolvedValue(async () => true);
      const actions = async () =>
        (await f.service.status({ probe: false, includeDesktop: true })).desktop?.actions;
      try {
        f.config.desktop = undefined;
        f.config.plugins = policy;
        expect(await actions()).toEqual([]);
        stored.mockResolvedValueOnce(true);
        expect(await actions()).toEqual(["off"]);
        selectInteractive();
        f.config.plugins = { ...f.config.plugins, ...policy };
        expect(await actions()).toEqual(["off"]);
        expect(capture).toHaveBeenCalledOnce();
        f.config.plugins = { entries: { "cua-computer": { enabled: false } } };
        expect(await actions()).toEqual(["setup", "off"]);
        expect(startHost).not.toHaveBeenCalled();
      } finally {
        platform.mockRestore();
      }
    },
  );

  it("distinguishes a replacement approval from an applied idle desktop", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    const platform = mockProcessPlatform("linux");
    const path = resolveConfigPath();
    const saved = { ...f.config, desktop: { computer: "replacement-selection" } };
    const source: { path: string; hash: string; config: OpenClawConfig } = {
      path,
      hash: "private-hash",
      config: saved,
    };
    const service = createGatewayComputerService({
      getConfig: () => f.config,
      getAcceptedSource: () => source,
      getPluginRegistry: () => f.registry,
    });
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
    const status = async () =>
      (await service.status({ probe: false, includeDesktop: true })).desktop;
    try {
      service.desktopTests.record(saved, path, { outcome: "passed", atMs: 42 });
      const interactive = {
        target: "interactive",
        approval: "valid",
        availability: "unknown",
        lastTest: { outcome: "passed" },
      };
      const pending = await status();
      expect(pending).toMatchObject({
        ...interactive,
        pendingApplication: true,
        actions: ["test", "off"],
      });
      expect(capture).toHaveBeenCalledExactlyOnceWith(saved.desktop.computer, path);
      for (const value of [logicalId, saved.desktop.computer, source.hash]) {
        expect(JSON.stringify(pending)).not.toContain(value);
      }
      await withEnvAsync({ OPENCLAW_CUA_DRIVER_ENDPOINT: "fixture" }, async () => {
        const manual = await status();
        expect(manual).toMatchObject({ target: "manual", actions: ["off"] });
        expect(manual).not.toHaveProperty("pendingApplication");
      });
      f.config.desktop = { computer: "off" };
      expect(await status()).toMatchObject({ target: "none", pendingApplication: true });
      f.config.desktop = saved.desktop;
      f.config.plugins = undefined;
      expect(await status()).toMatchObject({
        pendingApplication: true,
        availability: "unavailable",
      });
      f.config.plugins = saved.plugins;
      const idle = await status();
      expect(idle).toMatchObject(interactive);
      expect(idle).not.toHaveProperty("pendingApplication");
      capture.mockResolvedValueOnce(async () => false);
      expect(await status()).toMatchObject({
        approval: "missing",
        availability: "unavailable",
        actions: ["setup", "off"],
      });
      const managed = { host: { enabled: true, managed: true } };
      f.config.desktop = managed;
      source.config = { ...saved, desktop: { ...managed, computer: saved.desktop.computer } };
      const overridden = await status();
      expect(overridden).toMatchObject({ target: "managed", actions: ["off"] });
      expect(overridden).not.toHaveProperty("pendingApplication");
      expect(startHost).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
      await service.close();
    }
  });

  it("projects desktop evidence only for the tested profile and target without launching", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    const platform = mockProcessPlatform("darwin");
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => true);
    const status = async () =>
      (await f.service.status({ probe: false, includeDesktop: true })).desktop;
    try {
      expect(await status()).toMatchObject({
        platform: "darwin",
        target: "interactive",
        selection: "on",
        approval: "valid",
        availability: "unknown",
        lastTest: null,
        actions: ["test", "repair", "off"],
      });
      f.service.desktopTests.record(f.config, resolveConfigPath(), {
        outcome: "failed",
        step: "accessibility",
        atMs: 42,
      });
      const failed = await status();
      expect(failed?.permissions).toContainEqual({ id: "accessibility", state: "missing" });
      expect(failed?.lastTest).toEqual({ outcome: "failed", step: "accessibility", atMs: 42 });
      expect(JSON.stringify(failed)).not.toContain(logicalId);
      f.config.desktop = { computer: "different-selection" };
      capture.mockResolvedValue(async () => false);
      expect(await status()).toMatchObject({
        approval: "missing",
        availability: "unavailable",
        lastTest: null,
        actions: ["setup", "off"],
      });
      expect(startHost).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("keeps a live desktop available after another agent fails policy", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    const platform = mockProcessPlatform("darwin");
    try {
      using capture = vi
        .spyOn(consent, "captureComputerConsent")
        .mockResolvedValue(async () => true);
      expect((await f.service.status()).available).toBe(true);
      const failure = { outcome: "failed", step: "policy", atMs: 42 } as const;
      f.service.desktopTests.record(f.config, resolveConfigPath(), failure);
      expect(
        (await f.service.status({ probe: false, includeDesktop: true })).desktop,
      ).toMatchObject({
        availability: "available",
        lastTest: failure,
      });
      expect(capture).toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("offers Windows retesting without probing identity or asking for a second approval", async () => {
    const { resolveConfigPath } = await import("../../config/paths.js");
    selectInteractive();
    const platform = mockProcessPlatform("win32");
    using capture = vi.spyOn(consent, "captureComputerConsent");
    try {
      const status = async () =>
        (await f.service.status({ probe: false, includeDesktop: true })).desktop;
      expect(await status()).toMatchObject({
        selection: "on",
        approval: "unknown",
        actions: ["test", "off"],
      });
      f.service.desktopTests.record(f.config, resolveConfigPath(), {
        outcome: "failed",
        step: "approval",
        atMs: 42,
      });
      expect(await status()).toMatchObject({ approval: "missing", actions: ["setup", "off"] });
      expect(capture).not.toHaveBeenCalled();
      expect(startHost).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it("keeps the Gateway profile in desktop recovery commands", async () => {
    await withEnvAsync(
      { OPENCLAW_PROFILE: "example", OPENCLAW_CONTAINER_HINT: undefined },
      async () => {
        const command = "--profile example configure --section desktop";
        f.config.desktop = { computer: "off" };
        expect.soft((await f.declared()).error).toContain(command);
        selectInteractive();
        const read = vi.fn(async () => true);
        using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
        expect((await f.service.status()).available).toBe(true);
        read.mockResolvedValue(false);
        await expect(f.invoke()).rejects.toThrow(command);
        expect(capture).toHaveBeenCalledOnce();
        f.calls({ start: 1, snapshot: 0 });
      },
    );
  });

  it.each(["screen.snapshot", "list_windows", "left_click", "type", "status"])(
    "retires a lost login before reusing a prepared worker for %s",
    async (operation) => {
      selectInteractive();
      using capture = vi
        .spyOn(consent, "captureComputerConsent")
        .mockResolvedValue(async () => true);
      const login = vi.fn(async () => {});
      const start = startHost.getMockImplementation()!;
      startHost.mockImplementationOnce((options) => {
        options.onLoginBound?.(login);
        return start(options);
      });
      await f.service.status();
      await f.invoke();
      login.mockRejectedValueOnce(new Error("login lost"));
      if (operation === "status") {
        expect(await f.service.status()).toMatchObject({ available: false, error: "login lost" });
      } else {
        const request =
          operation === "screen.snapshot"
            ? f.request({ idempotencyKey: "next" })
            : operation === "left_click"
              ? f.click("next")
              : f.request({
                  command: "computer.act",
                  idempotencyKey: "next",
                  params: {
                    executionId: logicalId,
                    action: operation,
                    ...(operation === "type" ? { text: "test" } : {}),
                  },
                });
        await expect(f.service.invoke(request)).rejects.toThrow("login lost");
      }
      f.calls({ start: 1, snapshot: 1, act: 0 });
      expect(f.children[0]!.close).toHaveBeenCalledOnce();
      expect((await f.service.status()).computerUse?.provider.generation).toBe("generation-2");
      expect(capture).toHaveBeenCalledTimes(2);
      await expect(f.invoke({ generation: "generation-1" })).rejects.toThrow(
        "COMPUTER_STALE_OBSERVATION",
      );
    },
  );

  it.each(["ordered", "inverted"])(
    "dispatches overlapping approved clicks in admission order: %s",
    async (mode) => {
      selectInteractive();
      const read = vi.fn(async () => true);
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      const harness = createDispatchTestHarness({
        extraHandlers: computerHandlers,
        buildRequestContext: () => ({
          gatewayComputerService: f.service,
          getRuntimeConfig: () => f.config,
          isConnectionActive: () => true,
        }),
      });
      const client = createOperatorWsClient({
        socket: new EventEmitter(),
        scopes: ["operator.read", "operator.write"],
      });
      const send = async (id: string, x?: number) => {
        const { command, params, generation, idempotencyKey } = f.click(id);
        await harness.dispatcher.dispatch(
          x === undefined
            ? requestFrame(id, "computer.status")
            : requestFrame(id, "computer.invoke", {
                command,
                params: { ...params, x },
                generation,
                idempotencyKey,
              }),
          client,
        );
        expect(await harness.awaitResponseFrame(id)).toMatchObject({ ok: true });
      };
      await send("status");
      expect(capture).toHaveBeenCalledOnce();
      using admitted = vi.spyOn(f.service, "invoke");
      using child = vi.spyOn(f.children[0]!, "invoke");
      const first = createDeferredCore<boolean>();
      const second = createDeferredCore<boolean>();
      read.mockClear().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const one = send("one", 1);
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      const two = send("two", 2);
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(2));
      if (mode === "inverted") {
        second.resolve(true);
      } else {
        first.resolve(true);
      }
      await nextTurn();
      first.resolve(true);
      second.resolve(true);
      await Promise.all([one, two]);
      expect(read).toHaveBeenCalledTimes(2);
      expect(child.mock.calls.map(([request]) => request.params.x)).toEqual([1, 2]);
    },
  );

  it("unblocks input while state access preparation is still pending", async () => {
    const state = await import("../../state/openclaw-state-db-readonly.js");
    const owner = await import("../../infra/gateway-state-owner.js");
    selectInteractive();
    const read = vi.fn(async (_signal?: AbortSignal) => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    const gate = createDeferredCore();
    const entered = createDeferredCore();
    using access = vi
      .spyOn(owner, "prepareStateDatabaseReadAccess")
      .mockImplementationOnce(async () => {
        entered.resolve();
        await gate.promise;
        return undefined;
      });
    let completion: Promise<unknown> | undefined;
    read.mockImplementationOnce(async (signal) => {
      completion = state.executeExistingOpenClawStateRead(
        {},
        { type: "machineState.read", input: { key: "desktop.computer.fixture" } },
        { live: true, signal },
      );
      await completion;
      return true;
    });
    const controller = new AbortController();
    const first = f.service.invoke({ ...f.click("stalled"), signal: controller.signal });
    const results = Promise.allSettled([first, f.service.invoke(f.click("next"))]);
    const observed = observeSettlement(results);
    try {
      await entered.promise;
      controller.abort(new Error("cancelled"));
      await nextTurn();
      expect(observed.settled).toHaveBeenCalledOnce();
      f.calls({ act: 1 });
    } finally {
      gate.resolve();
      await completion?.catch(() => {});
      await results;
    }
    expect(access).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledOnce();
    await expect(completion).rejects.toThrow("cancelled");
    f.calls({ act: 1 });
  });

  it.each([false, true])(
    "cancels a computer.status waiter during consent (shared: %s)",
    async (shared) => {
      selectInteractive();
      const gate = createDeferredCore<boolean>();
      const started = createDeferredCore();
      const read = vi
        .fn(async (_signal?: AbortSignal) => true)
        .mockImplementationOnce(() => {
          started.resolve();
          return gate.promise;
        });
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      const context = createContext();
      context.gatewayComputerService = f.service;
      const controller = new AbortController();
      const respond = vi.fn();
      const first = computerHandlers["computer.status"]!({
        req: { type: "req", id: "status", method: "computer.status", params: {} },
        params: {},
        context,
        respond,
        signal: controller.signal,
        client: createOperatorWsClient(),
        isWebchatConnect: () => false,
      });
      await started.promise;
      const retained = shared ? f.service.status() : undefined;
      try {
        controller.abort();
        await nextTurn();
        expect(respond.mock.calls[0]?.[0]).toBe(false);
        expect(read.mock.calls[0]?.[0]?.aborted).toBe(!shared);
        expect(startHost).not.toHaveBeenCalled();
      } finally {
        gate.resolve(true);
        await first;
        await retained;
      }
      expect(capture).toHaveBeenCalledOnce();
      expect(startHost).toHaveBeenCalledTimes(shared ? 1 : 0);
      if (retained) {
        expect((await retained).available).toBe(true);
      }
    },
  );

  it.each(["cancel", "timeout"])(
    "releases pending consent on %s before the next click",
    async (mode) => {
      selectInteractive();
      const read = vi.fn(async (_signal?: AbortSignal) => true);
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      await f.service.status();
      const gate = createDeferredCore<boolean>();
      const controller = new AbortController();
      read
        .mockClear()
        .mockImplementationOnce((signal) =>
          racePromiseWithAbortSignal(gate.promise, signal, (s) => s.reason),
        );
      using child = vi.spyOn(f.children[0]!, "invoke");
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      try {
        const first = f.service.invoke({
          ...f.click("first"),
          signal: controller.signal,
          timeoutMs: 20,
        });
        const live = f.service.invoke({ ...f.click("next"), timeoutMs: 100 });
        const results = Promise.allSettled([first, live]);
        await vi.advanceTimersByTimeAsync(5);
        expect(read).toHaveBeenCalledOnce();
        expect(child).not.toHaveBeenCalled();
        if (mode === "cancel") {
          controller.abort(new Error("cancelled"));
        }
        await vi.advanceTimersByTimeAsync(mode === "cancel" ? 0 : 15);
        expect(read).toHaveBeenCalledTimes(2);
        expect(capture).toHaveBeenCalledOnce();
        expect(child.mock.calls.map(([request]) => request.timeoutMs)).toEqual([
          mode === "cancel" ? 95 : 80,
        ]);
        expect(await results).toMatchObject([{ status: "rejected" }, { status: "fulfilled" }]);
      } finally {
        gate.resolve(true);
        vi.useRealTimers();
      }
    },
  );

  it.each([
    [15, undefined, 15],
    [90_000, undefined, 90_000],
    [10, 80_000, 80_000],
    [90_000, 20, 20],
  ] as const)(
    "passes only the unspent invocation budget (%i, %s)",
    async (configured, override, expected) => {
      selectInteractive();
      const gate = createDeferredCore<boolean>();
      const read = vi.fn(async () => true);
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      await f.service.status();
      read.mockReturnValueOnce(gate.promise);
      using child = vi.spyOn(f.children[0]!, "invoke");
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.invoke": configured }));
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      try {
        const result = f.service.invoke({ ...f.click("budget"), timeoutMs: override });
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(child).not.toHaveBeenCalled();
        gate.resolve(true);
        await result;
        expect(child.mock.calls[0]?.[0].timeoutMs).toBe(1);
        expect(capture).toHaveBeenCalledOnce();
      } finally {
        gate.resolve(true);
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
    },
  );

  it("charges queued clicks and fresh consent to the invocation timeout", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    expect(capture).toHaveBeenCalledOnce();
    const gate = createDeferredCore<boolean>();
    read.mockClear().mockReturnValueOnce(gate.promise);
    using child = vi.spyOn(f.children[0]!, "invoke");
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const send = (key: string, timeoutMs: number) =>
        f.service.invoke({ ...f.click(key), timeoutMs });
      const expired = Promise.allSettled([send("checking", 20), send("queued", 10)]);
      const observed = observeSettlement(expired);
      const live = send("live", 100);
      await vi.advanceTimersByTimeAsync(19);
      expect(read).toHaveBeenCalledOnce();
      expect(child).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(observed.settled).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
      expect(child.mock.calls.map(([request]) => request.timeoutMs)).toEqual([80]);
      gate.resolve(true);
      await live;
      expect(child).toHaveBeenCalledOnce();
      expect(await expired).toMatchObject([
        {
          status: "rejected",
          reason: expect.objectContaining({ message: "Gateway computer invocation timed out" }),
        },
        {
          status: "rejected",
          reason: expect.objectContaining({ message: "Gateway computer invocation timed out" }),
        },
      ]);
    } finally {
      gate.resolve(true);
      vi.useRealTimers();
    }
  });

  it("bounds consent and queued input by the default invocation timeout", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    const gate = createDeferredCore<boolean>();
    read.mockClear().mockReturnValueOnce(gate.promise);
    using child = vi.spyOn(f.children[0]!, "invoke");
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const expired = Promise.allSettled([f.invoke(), f.service.invoke(f.click("queued"))]);
      const observed = observeSettlement(expired);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(observed.settled).not.toHaveBeenCalled();
      const live = f.invoke({ idempotencyKey: "live" });
      await vi.advanceTimersByTimeAsync(1_000);
      const settledAtDeadline = observed.settled.mock.calls.length;
      gate.resolve(true);
      await live;
      expect(child.mock.calls.map(([request]) => [request.command, request.timeoutMs])).toEqual([
        ["screen.snapshot", 59_000],
      ]);
      expect(settledAtDeadline).toBe(1);
      expect(capture).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
      const timeout = {
        status: "rejected",
        reason: expect.objectContaining({ message: "Gateway computer invocation timed out" }),
      };
      expect(await expired).toMatchObject([timeout, timeout]);
    } finally {
      gate.resolve(true);
      vi.useRealTimers();
    }
  });

  it("cancels queued input without bypassing consent or blocking the worker after handoff", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    expect(capture).toHaveBeenCalledOnce();
    const gate = createDeferredCore<boolean>();
    const response = createDeferredCore<unknown>();
    using child = vi.spyOn(f.children[0]!, "invoke").mockReturnValueOnce(response.promise);
    read.mockClear().mockReturnValueOnce(gate.promise);
    const first = f.service.invoke(f.click("first"));
    let last: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      const controller = new AbortController();
      const cancelled = f.service.invoke({ ...f.click("cancel"), signal: controller.signal });
      const observed = observeSettlement(cancelled);
      last = f.invoke();
      await nextTurn();
      controller.abort();
      await nextTurn();
      expect(observed.settled).toHaveBeenCalledOnce();
      await expect(cancelled).rejects.toThrow();
      expect(read).toHaveBeenCalledOnce();
      expect(child).not.toHaveBeenCalled();
      gate.resolve(true);
      await nextTurn();
      expect(child.mock.calls.map(([request]) => request.command)).toEqual([
        "computer.act",
        "screen.snapshot",
      ]);
      await expect(last).resolves.toEqual(screenshot);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(true);
      response.resolve({ ok: true });
      await Promise.all([first, last]);
    }
  });

  it("refuses queued input when approval ends after the preceding check", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    expect(capture).toHaveBeenCalledOnce();
    const gate = createDeferredCore<boolean>();
    read.mockClear().mockReturnValueOnce(gate.promise).mockResolvedValueOnce(false);
    using child = vi.spyOn(f.children[0]!, "invoke");
    const first = f.invoke();
    const second = f.service.invoke(f.click("revoked"));
    const results = Promise.allSettled([first, second]);
    await nextTurn();
    gate.resolve(true);
    expect(await results).toMatchObject([
      { status: "fulfilled" },
      {
        status: "rejected",
        reason: expect.objectContaining({ message: expect.stringContaining("confirm access") }),
      },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(child.mock.calls.map(([request]) => request.command)).toEqual(["screen.snapshot"]);
    expect(f.children[0]!.close).toHaveBeenCalledOnce();
  });

  it.each(["initial", "recheck"])(
    "releases Mac provisioning during a blocked %s consent read",
    async (phase) => {
      selectInteractive();
      const platform = mockProcessPlatform("darwin");
      const entered = createDeferredCore<AbortSignal | undefined>();
      const gate = createDeferredCore<boolean>();
      const read = vi.fn(async (_signal?: AbortSignal) => true);
      if (phase === "recheck") {
        read.mockResolvedValueOnce(true);
      }
      read.mockImplementationOnce((signal) => {
        entered.resolve(signal);
        return gate.promise;
      });
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      const completed = vi.fn();
      using install = vi
        .spyOn(mac, "provisionMacGatewayDesktop")
        .mockImplementation(async ({ requireConsent }) => {
          await requireConsent();
          completed();
        });
      const controller = new AbortController();
      const first = f.service.provisionDesktop(controller.signal);
      const observed = observeSettlement(first);
      try {
        const signal = await entered.promise;
        controller.abort(new Error("maintenance cancelled"));
        await nextTurn();
        expect(observed.settled).toHaveBeenCalledOnce();
        expect(signal?.aborted).toBe(true);
        await expect(first).rejects.toThrow("maintenance cancelled");
        expect(completed).not.toHaveBeenCalled();
        await f.service.provisionDesktop(new AbortController().signal);
        expect(capture).toHaveBeenCalledTimes(2);
        expect(install).toHaveBeenCalledTimes(phase === "initial" ? 1 : 2);
      } finally {
        gate.resolve(true);
        await observed.done;
        platform.mockRestore();
      }
      await nextTurn();
      expect(completed).toHaveBeenCalledOnce();
      expect(startHost).not.toHaveBeenCalled();
    },
  );

  it.each(["interrupted", "paused", "unrelated", "off", "revoked", "disabled"])(
    "finishes scheduled Mac provisioning after plugin reload: %s",
    async (mode) => {
      selectInteractive();
      const platform = mockProcessPlatform("darwin");
      using pressure = vi.spyOn(memory, "isMemoryPressureHigh");
      pressure.mockReturnValue(false);
      using capture = vi
        .spyOn(consent, "captureComputerConsent")
        .mockResolvedValue(async () => true);
      const clock = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler(clock.clock);
      const warn = vi.fn();
      const installDone = vi.fn();
      const interrupted = !["paused", "unrelated"].includes(mode);
      using install = vi
        .spyOn(mac, "provisionMacGatewayDesktop")
        .mockImplementation(async ({ signal }) => {
          if (interrupted && install.mock.calls.length === 1) {
            const reload = f.service.preparePluginReload({
              changedPluginIds: new Set(["cua-computer"]),
            });
            await reload.drain();
            for (const entry of f.registry.nodeHostCommands) {
              entry.command = { ...entry.command };
            }
            reload.resume();
            expect(signal.aborted).toBe(true);
            signal.throwIfAborted();
          }
          installDone();
        });
      scheduleMacGatewayMaintenance({
        service: f.service,
        scheduler,
        delayMs: 10,
        isClosing: () => false,
        isBusy: () => false,
        log: { warn },
      });
      try {
        const reload = f.service.preparePluginReload({
          changedPluginIds: new Set([mode === "paused" ? "cua-computer" : "other"]),
        });
        await reload.drain();
        await clock.advanceBy(10);
        reload.resume();
        expect(scheduler.nextWakeAtMs).toBe(mode === "unrelated" ? null : 30_010);
        if (mode === "disabled") {
          f.config.plugins = { enabled: false };
        } else if (mode === "off") {
          f.config.desktop!.computer = "off";
        } else if (mode === "revoked") {
          capture.mockResolvedValue(async () => false);
        }
        await clock.advanceBy(30_000);
        const disabled = mode === "off" || mode === "disabled";
        expect(installDone).toHaveBeenCalledTimes(disabled || mode === "revoked" ? 0 : 1);
        expect(capture).toHaveBeenCalledTimes(interrupted && !disabled ? 2 : 1);
        expect(warn).toHaveBeenCalledTimes(mode === "revoked" ? 1 : 0);
        expect(scheduler.nextWakeAtMs).toBeNull();
      } finally {
        platform.mockRestore();
        await scheduler.stop();
      }
    },
  );

  it.each([
    "close",
    "abort",
    "authority",
    "foreign close",
    "duplicate",
    "takeover",
    "failed close",
  ])("orders the first interactive request with %s during consent", async (mode) => {
    selectInteractive();
    const entered = createDeferredCore();
    const gate = createDeferredCore();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    expect(capture).toHaveBeenCalledOnce();
    read.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      return true;
    });
    const controller = new AbortController();
    const assertCurrent = vi.fn(() => {});
    const first = f.invoke({
      signal: controller.signal,
      assertCurrent,
      ...(mode === "takeover"
        ? {
            command: "computer.act" as const,
            params: { action: "__take_control", executionId: logicalId },
          }
        : {}),
    });
    const settled = Promise.allSettled([first]);
    let duplicate: Promise<unknown> | undefined;
    await whileHeld(gate, async () => {
      await entered.promise;
      expect((await f.service.status()).available).toBe(true);
      if (mode === "close" || mode === "takeover") {
        await expect(f.service.invoke(f.closeRequest())).resolves.toEqual({ ok: true });
      } else if (mode === "failed close") {
        vi.mocked(f.children[0]!.close).mockRejectedValueOnce(new Error("cleanup failed"));
        await expect(f.service.invoke(f.closeRequest())).rejects.toThrow("cleanup failed");
      } else if (mode === "abort") {
        controller.abort(new Error("admission cancelled"));
      } else if (mode === "authority") {
        assertCurrent.mockImplementation(() => {
          throw new Error("authority lost");
        });
      } else if (mode === "foreign close") {
        await expect(f.invoke({ ...f.closeRequest(), owner: "session-b" })).rejects.toThrow(
          "COMPUTER_HOST_BUSY",
        );
      } else {
        duplicate = f.invoke();
        await expect(f.invoke({ owner: "session-b" })).rejects.toThrow("COMPUTER_HOST_BUSY");
      }
      f.calls({ snapshot: 0 });
    });
    if (mode !== "foreign close" && mode !== "duplicate") {
      expect((await settled)[0]?.status).toBe("rejected");
      f.calls({ snapshot: 0, open: 0 });
      expect(f.desktop.takeControl).not.toHaveBeenCalled();
      if (mode === "failed close") {
        await expect(f.service.invoke(f.closeRequest())).resolves.toEqual({ ok: true });
        expect(f.children[0]?.close).toHaveBeenCalledTimes(2);
      } else if (mode === "close" || mode === "takeover") {
        expect(f.children[0]?.close).toHaveBeenCalledOnce();
      } else {
        await expect(f.invoke({ owner: "session-b" })).resolves.toEqual(screenshot);
      }
    } else {
      await expect(first).resolves.toEqual(screenshot);
      if (duplicate) {
        await expect(duplicate).resolves.toEqual(screenshot);
      }
      f.calls({ snapshot: 1 });
    }
  });

  it("joins revoked active input and execution close to the same cleanup", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    await f.service.status();
    await f.invoke();
    expect(capture).toHaveBeenCalledOnce();
    const cleanup = f.holdCleanup();
    read.mockResolvedValue(false);
    const action = f.service.invoke(f.click("revoked"));
    const observed = observeSettlement(action);
    await vi.waitFor(() => expect(f.physicalClose).toHaveBeenCalledOnce());
    const close = f.service.invoke(f.closeRequest());
    await expectCleanupHeld(cleanup, close, () => {
      expect(observed.settled).not.toHaveBeenCalled();
      f.calls({ act: 0, close: 1 });
    });
    await expect(action).rejects.toThrow("confirm access");
    f.calls({ act: 0, close: 1 });
  });

  it("declares a warm login-bound desktop without probing the seat during tool preparation", async () => {
    selectInteractive();
    const read = vi.fn(async () => true);
    using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
    const login = vi.fn(async () => {});
    const start = startHost.getMockImplementation()!;
    startHost.mockImplementationOnce((options) => {
      options.onLoginBound?.(login);
      return start(options);
    });
    expect((await f.service.status()).available).toBe(true);
    expect(capture).toHaveBeenCalledOnce();
    login.mockClear();
    const context = createContext();
    context.gatewayComputerService = f.service;
    const prepare = () =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:discovery",
          gatewayContextResolver: () => context,
        },
        () => loadPairedComputerUseAvailabilityForSurface({ computerAllowed: true }),
      );
    const prepared = (await prepare())?.prepared;
    expect(login).not.toHaveBeenCalled();
    expect(prepared?.gateway).toMatchObject({ configured: true, available: false });
    expect(prepared?.actions).toContain("screenshot");
    read.mockResolvedValue(false);
    await prepare();
    expect(f.children[0]!.close).toHaveBeenCalledOnce();
    expect(login).not.toHaveBeenCalled();
  });

  it.each(["revoked", "unreadable", "failed close", "shutdown"])(
    "returns passive tool availability before interactive cleanup: %s",
    async (mode) => {
      selectInteractive();
      const read = vi.fn(async () => true);
      using capture = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(read);
      await f.service.status();
      expect(capture).toHaveBeenCalledOnce();
      const context = createContext();
      context.gatewayComputerService = f.service;
      const prepare = (modelHasVision: boolean) =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: "agent:main:discovery",
            gatewayContextResolver: () => context,
          },
          () =>
            loadPairedComputerUseAvailabilityForSurface({ computerAllowed: true, modelHasVision }),
        );
      expect((await prepare(true))?.prepared?.gateway?.available).toBe(true);
      const cleanup = createDeferredCore();
      const entered = createDeferredCore();
      const close = vi.mocked(f.children[0]!.close).mockImplementationOnce(async () => {
        entered.resolve();
        await cleanup.promise;
        if (mode === "failed close") {
          throw new Error("fixture shutdown failed");
        }
      });
      if (mode === "unreadable") {
        read.mockRejectedValueOnce(new Error("unreadable"));
      } else {
        read.mockResolvedValueOnce(false);
      }
      expect(await prepare(false)).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
      const discovery = prepare(true);
      const observed = observeSettlement(discovery);
      let joined: Promise<unknown> | undefined;
      await whileHeld(cleanup, async () => {
        await entered.promise;
        await nextTurn();
        expect(observed.settled).toHaveBeenCalledOnce();
        expect((await discovery)?.prepared?.gateway).toMatchObject({
          configured: true,
          available: false,
        });
        await expect(f.invoke()).rejects.toThrow("COMPUTER_STALE_OBSERVATION");
        joined = mode === "shutdown" ? f.service.close() : f.service.status();
        const waiting = observeSettlement(joined);
        await nextTurn();
        expect(waiting.settled).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
        f.calls({ start: 1, snapshot: 0 });
      });
      if (mode === "shutdown") {
        await joined;
        expect((await f.service.status()).available).toBe(false);
        f.calls({ start: 1 });
        return;
      }
      if (mode === "failed close") {
        expect(await joined).toMatchObject({ available: false, error: "fixture shutdown failed" });
        f.calls({ start: 1 });
      }
      expect(await (mode === "failed close" ? f.service.status() : joined)).toMatchObject({
        available: true,
      });
      expect(close).toHaveBeenCalledTimes(mode === "failed close" ? 2 : 1);
      f.calls({ start: 2 });
    },
  );

  it.each(["prepare", "status", "declared", "snapshot", "input", "replace", "close", "unreadable"])(
    "retires a revoked interactive worker without a config reload: %s",
    async (operation) => {
      selectInteractive();
      let approved: string | undefined = logicalId;
      const read = vi.fn(async (selection: string) => selection === approved);
      using check = vi
        .spyOn(consent, "captureComputerConsent")
        .mockImplementation(async (selection) => () => read(selection));
      if (operation === "prepare") {
        const delayed = delayReadiness();
        const preparing = f.service.status();
        await whileHeld(delayed.ready, async () => {
          await delayed.started;
          approved = undefined;
        });
        expect(await preparing).toMatchObject({ configured: true, available: false });
      } else {
        expect((await f.service.status()).available).toBe(true);
        await f.invoke();
        expect((await f.service.status()).available).toBe(true);
        expect(check).toHaveBeenCalledOnce();
        approved = operation === "replace" ? "223e4567-e89b-42d3-a456-426614174000" : undefined;
        if (operation === "close") {
          read.mockClear();
          await f.service.invoke(f.closeRequest());
          expect(read).not.toHaveBeenCalled();
        } else if (operation === "unreadable") {
          read.mockRejectedValueOnce(new Error("state unavailable"));
          await expect(f.service.invoke(f.click("fresh"))).rejects.toThrow("state unavailable");
        } else if (operation === "status" || operation === "declared") {
          expect(await f.service.status({ probe: operation === "status" })).toMatchObject({
            configured: true,
            available: false,
          });
        } else {
          const request =
            operation === "snapshot" ? f.request({ idempotencyKey: "fresh" }) : f.click("fresh");
          await expect(f.service.invoke(request)).rejects.toThrow("confirm access");
        }
        f.calls({ snapshot: 1, act: 0, start: 1 });
        if (approved) {
          f.config.desktop = { computer: approved };
          expect((await f.service.status()).available).toBe(true);
        }
      }
      expect(check).toHaveBeenCalledWith(logicalId);
      expect(f.children[0]?.close).toHaveBeenCalledOnce();
    },
  );

  it("launches the opted-in bundled provider on the native desktop and retires it on disable", async () => {
    const plugin = f.registry.plugins[0]!;
    plugin.id = "cua-computer";
    for (const entry of f.registry.nodeHostCommands) {
      entry.pluginId = plugin.id;
    }
    f.config.desktop = undefined;
    const entry = { enabled: false };
    f.config.plugins = { entries: { [plugin.id]: entry } };
    expect((await f.service.status()).configured).toBe(false);
    expect(startHost).not.toHaveBeenCalled();
    entry.enabled = true;
    using check = vi.spyOn(consent, "captureComputerConsent").mockResolvedValue(async () => false);
    expect((await f.service.status()).available).toBe(true);
    expect(startHost).toHaveBeenCalledWith(
      expect.objectContaining({ native: false, env: process.env }),
    );
    expect(check).not.toHaveBeenCalled();
    f.config.desktop = { computer: logicalId };
    await f.service.reconcileRuntimePolicy();
    expect(f.children[0]?.close).toHaveBeenCalledOnce();
    expect((await f.service.status()).available).toBe(false);
    expect(startHost).toHaveBeenCalledOnce();
    check.mockResolvedValue(async () => true);
    plugin.origin = "config";
    f.registry.plugins.push({ ...plugin, origin: "bundled", enabled: false, status: "disabled" });
    expect((await f.service.status()).available).toBe(false);
    expect(startHost).toHaveBeenCalledOnce();
    f.registry.plugins.pop();
    plugin.origin = "bundled";
    expect((await f.service.status()).available).toBe(true);
    expect(startHost).toHaveBeenLastCalledWith(
      expect.objectContaining({ native: true, pluginIds: [plugin.id] }),
    );
    await f.service.invoke(f.click("first"));
    expect(f.act).toHaveBeenCalledOnce();
    f.config.desktop.computer = "223e4567-e89b-42d3-a456-426614174000";
    await f.service.reconcileRuntimePolicy();
    expect(f.children[1]?.close).toHaveBeenCalledOnce();
    expect((await f.service.status()).available).toBe(true);
    f.config.desktop.computer = "off";
    await f.service.reconcileRuntimePolicy();
    expect(f.children[2]?.close).toHaveBeenCalledOnce();
    expect(await f.service.status()).toMatchObject({
      configured: true,
      available: false,
      error: expect.stringContaining("off"),
    });
    expect(entry.enabled).toBe(true);
    expect(startHost).toHaveBeenCalledTimes(3);
    f.config.desktop = undefined;
    entry.enabled = false;
    expect((await f.service.status()).configured).toBe(false);
  });

  it("provisions only a confirmed active Mac selection without starting a worker", async () => {
    mockProcessPlatform("darwin");
    try {
      const plugin = f.registry.plugins[0]!;
      plugin.id = "cua-computer";
      for (const entry of f.registry.nodeHostCommands) {
        entry.pluginId = plugin.id;
      }
      f.config.plugins = { entries: { [plugin.id]: { enabled: true } } };
      f.config.desktop = undefined;
      using check = vi
        .spyOn(consent, "captureComputerConsent")
        .mockResolvedValue(async () => false);
      using install = vi.spyOn(mac, "provisionMacGatewayDesktop").mockResolvedValue();
      const run = () => f.service.provisionDesktop(new AbortController().signal);
      await run();
      expect(check).not.toHaveBeenCalled();
      f.config.desktop = { computer: logicalId };
      await expect(run()).rejects.toThrow("confirm access");
      expect(install).not.toHaveBeenCalled();
      check.mockResolvedValue(async () => true);
      await run();
      expect(install).toHaveBeenCalledWith(expect.objectContaining({ setupConfirmed: true }));
      await f.service.close();
      await run();
      expect(install).toHaveBeenCalledOnce();
      expect(startHost).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not publish a native computer whose desktop target changes during readiness", async () => {
    f.config.desktop!.host!.enabled = false;
    const delayed = delayReadiness();
    const discovering = f.service.status();
    await whileHeld(delayed.ready, async () => {
      await delayed.started;
      f.config.desktop!.host!.enabled = true;
    });
    expect(await discovering).toMatchObject({ available: false });
    expect(delayed.close).toHaveBeenCalledOnce();
    expect(await f.service.status()).toMatchObject({ available: true });
    expect(startHost.mock.calls[1]![0].env).toBe(f.leases[0]!.env);
    f.calls({ start: 2, open: 0 });
  });

  it.each(["policy change", "operator disconnect"] as const)(
    "joins native cleanup on %s before another discovery",
    async (cause) => {
      const disconnect = cause === "operator disconnect";
      f.config.desktop!.host!.enabled = disconnect;
      const owner = new AbortController();
      await f.service.status();
      await f.invoke(disconnect ? { ownerSignal: owner.signal } : {});
      if (disconnect) {
        await f.service.invoke(f.click("click-1"));
      }
      const cleanup = f.holdCleanup();
      if (disconnect) {
        owner.abort();
      } else {
        f.config.desktop!.host!.enabled = true;
      }
      const pending = disconnect ? f.service.status() : f.service.reconcileRuntimePolicy();
      const result = await expectCleanupHeld<Awaited<typeof pending>>(
        cleanup,
        pending,
        async () => {
          if (!disconnect) {
            await expect(f.invoke({ idempotencyKey: "after-reload" })).rejects.toThrow(
              "COMPUTER_STALE_OBSERVATION",
            );
          }
          expect(startComputerHostProcess).toHaveBeenCalledOnce();
          if (disconnect) {
            expect(f.leases[0]!.release).not.toHaveBeenCalled();
          }
        },
      );
      if (disconnect) {
        expect(result).toMatchObject({ available: true });
        f.calls({ release: 1, act: 1 });
      } else {
        f.calls({ start: 1, leases: 0 });
        expect(await f.service.status()).toMatchObject({ available: true });
        expect(startHost.mock.calls[1]![0].env).toBe(f.leases[0]!.env);
      }
      expect(startComputerHostProcess).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["commit", "rollback"])("joins provider revocation before reload %s", async (outcome) => {
    const original = await f.service.status();
    await f.invoke();
    const unrelated = f.service.preparePluginReload({ changedPluginIds: new Set(["other"]) });
    await unrelated.drain();
    unrelated.resume();
    expect(f.physicalClose).not.toHaveBeenCalled();
    expect(await f.service.status()).toEqual(original);

    const cleanup = f.holdCleanup();
    const reload = f.service.preparePluginReload({ changedPluginIds: new Set(["fixture"]) });
    expect(await f.service.status()).toMatchObject({
      available: false,
      error: expect.stringContaining("reloading"),
    });
    await expect(f.invoke({ idempotencyKey: "during-reload" })).rejects.toThrow("closed");
    await expectCleanupHeld(cleanup, reload.drain(), () => f.calls({ release: 0 }));
    f.calls({ release: 1 });
    if (outcome === "commit") {
      f.config.plugins!.entries!.fixture!.enabled = false;
    }
    reload.resume();
    const next = await f.service.status();
    if (outcome === "commit") {
      expect(next).toEqual({ configured: false, available: false });
      expect(startComputerHostProcess).toHaveBeenCalledTimes(1);
    } else {
      expect(next.available).toBe(true);
      expect(next.computerUse?.provider.generation).not.toBe(
        original.computerUse?.provider.generation,
      );
    }
  });

  it("releases a late desktop lease without launching the retired preparation after reload resumes", async () => {
    const acquired = createDeferredCore<DesktopComputerLease>();
    vi.spyOn(f.desktop, "acquireComputer").mockReturnValueOnce(acquired.promise);
    const discovering = f.service.status();
    const reload = f.service.preparePluginReload({ changedPluginIds: new Set(["fixture"]) });
    await reload.drain();
    reload.resume();
    const release = vi.fn();
    acquired.resolve({ env: {}, isCurrent: () => true, release });
    expect(await discovering).toMatchObject({ available: false });
    expect(startComputerHostProcess).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
    expect(await f.service.status()).toMatchObject({ available: true });
    expect(startComputerHostProcess).toHaveBeenCalledTimes(1);
  });

  it("discovers its managed computer without pairing and binds native executions to the requesting owner", async () => {
    expect(await f.service.status()).toMatchObject({ configured: true, available: true });
    expect(startHost.mock.calls[0]![0]).toMatchObject({
      env: f.leases[0]!.env,
      pluginIds: ["fixture"],
    });
    await expect(f.invoke()).resolves.toEqual(screenshot);
    const physicalId = f.openExecution.mock.calls[0]![0].executionId;
    expect(physicalId).not.toBe(logicalId);
    await f.service.invoke(f.click("click-1"));
    expect(JSON.parse(f.act.mock.calls[0]![0] ?? "{}")).toMatchObject({
      executionId: physicalId,
      action: "left_click",
    });
    for (const overrides of [
      { owner: "session-b" },
      { params: { executionId: "223e4567-e89b-42d3-a456-426614174000" } },
      {
        owner: "session-b",
        command: "computer.act" as const,
        params: { executionId: logicalId, action: "__close_execution" },
      },
    ]) {
      await expect(f.invoke(overrides)).rejects.toThrow("COMPUTER_HOST_BUSY");
    }
    f.calls({ open: 1, close: 0 });
    await f.service.close();
    f.calls({ close: 1, release: 1 });
  });

  it("joins duplicate pending input and prevents replay after settlement", async () => {
    const result = createDeferredCore<string>();
    f.snapshot.mockReturnValueOnce(result.promise);
    await f.service.status();
    const first = f.invoke();
    const duplicate = f.invoke();
    const joined = Promise.all([first, duplicate]);
    try {
      await expect(f.invoke({ params: { executionId: logicalId, maxWidth: 300 } })).rejects.toThrow(
        "different input",
      );
    } finally {
      result.resolve(JSON.stringify(screenshot));
    }
    await joined;
    expect(f.snapshot).toHaveBeenCalledTimes(1);
    await expect(f.invoke()).rejects.toThrow("already settled");
  });

  it("joins native preparation on shutdown and releases the acquired desktop after the child closes", async () => {
    const delayed = delayReadiness();
    const closed = createDeferredCore();
    const discovering = f.service.status();
    await delayed.started;
    delayed.close.mockImplementation(() => {
      delayed.ready.reject(new Error("Native preparation was closed"));
      return closed.promise;
    });
    await expectCleanupHeld(
      closed,
      f.service.close(),
      () => f.calls({ release: 0 }),
      delayed.close,
    );
    expect(await discovering).toMatchObject({ available: false });
    expect(f.leases[0]!.release).toHaveBeenCalled();
    expect(f.openExecution).not.toHaveBeenCalled();
  });

  it.each(["preparation", "execution"] as const)(
    "retains custody after failed %s cleanup and retries before discovery",
    async (stage) => {
      const cleanup = createDeferredCore();
      const message =
        stage === "preparation" ? "Native process could not be joined" : "native cleanup failed";
      const childClose = vi.fn(() => cleanup.promise).mockRejectedValueOnce(new Error(message));
      if (stage === "preparation") {
        startHost.mockImplementationOnce(() => ({
          ready: Promise.reject(new Error("Native preparation failed")),
          isCurrent: () => false,
          invoke: async () => {},
          close: childClose,
        }));
      } else {
        await f.service.status();
        await f.invoke();
        f.physicalClose.mockRejectedValue(new Error(message));
        await expect(f.stops[0]!()).rejects.toThrow(message);
        expect(f.leases[0]!.release).not.toHaveBeenCalled();
      }
      expect(await f.service.status()).toMatchObject({ available: false, error: message });
      f.calls({ release: 0, start: 1 });
      if (stage === "execution") {
        await expect(f.invoke({ idempotencyKey: "after-failure" })).rejects.toThrow(
          "COMPUTER_STALE_OBSERVATION",
        );
        expect(f.snapshot).toHaveBeenCalledOnce();
        f.physicalClose.mockImplementation(() => cleanup.promise);
      }
      const retry = await expectCleanupHeld(
        cleanup,
        f.service.status(),
        () => f.calls({ release: 0, start: 1 }),
        stage === "preparation" ? childClose : f.physicalClose,
        stage === "preparation" ? 2 : 3,
      );
      expect(retry).toMatchObject({ available: true });
      f.calls({ release: 1, start: 2 });
    },
  );

  it("reports a terminated helper's finalization failure while releasing its proven physical custody", async () => {
    await f.service.status();
    await f.invoke();
    const child = f.children[0]!;
    await child.close();
    const failure = new ComputerHostFinalizationError(
      new Error("Native helper exited unexpectedly"),
    );
    vi.spyOn(child, "close").mockRejectedValue(failure);
    await expect(f.service.invoke(f.closeRequest("completion"))).rejects.toBe(failure);
    expect(f.leases[0]!.release).toHaveBeenCalledTimes(1);
    expect(await f.service.status()).toMatchObject({ available: true });
    f.calls({ start: 2, snapshot: 1, open: 1 });
  });

  it("joins repeated execution close through failure and retries cleanup before releasing ownership", async () => {
    await f.service.status();
    await f.invoke();
    const cleanup = f.holdCleanup();
    const failure = new Error("native cleanup failed");
    const closeRequest = f.closeRequest();
    const first = f.service.invoke(closeRequest);
    const firstObserved = observeSettlement(first);
    await vi.waitFor(() => expect(f.physicalClose).toHaveBeenCalledTimes(1));
    const duplicate = f.service.invoke(closeRequest);
    const duplicateObserved = observeSettlement(duplicate);
    const results = Promise.allSettled([first, duplicate]);
    try {
      await expect(f.service.invoke({ ...closeRequest, owner: "session-b" })).rejects.toThrow(
        "COMPUTER_HOST_BUSY",
      );
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(duplicateObserved.settled).not.toHaveBeenCalled();
      expect(f.leases[0]!.release).not.toHaveBeenCalled();
    } finally {
      cleanup.reject(failure);
    }
    expect(await results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    await Promise.all([firstObserved.done, duplicateObserved.done]);
    await expect(f.service.invoke(closeRequest)).resolves.toEqual({ ok: true });
    expect(f.physicalClose).toHaveBeenLastCalledWith("completion");
    f.calls({ close: 2, release: 1 });
    expect(await f.service.status()).toMatchObject({ available: true });
    expect(startComputerHostProcess).toHaveBeenCalledTimes(2);
  });

  it.each(["plugins-disabled", "provider-disabled", "provider-default", "provider-unloaded"])(
    "does not start a computer when %s",
    async (mode) => {
      if (mode === "plugins-disabled") {
        f.config.plugins!.enabled = false;
      }
      if (mode === "provider-disabled") {
        f.config.plugins!.entries!.fixture!.enabled = false;
      }
      if (mode === "provider-default") {
        delete f.config.plugins!.entries!.fixture;
      }
      if (mode === "provider-unloaded") {
        f.registry.plugins[0]!.status = "error";
      }
      expect(await f.service.status()).toEqual({ configured: false, available: false });
      f.calls({ start: 0, leases: 0 });
    },
  );
});

it("pauses provider input during human control but permits observation and source-owned takeover", async () => {
  await f.service.status();
  vi.mocked(f.desktop.assertComputerInputAllowed).mockImplementation(() => {
    throw new Error("Computer input paused while the operator has control");
  });
  await expect(f.service.invoke(f.click("human-held"))).rejects.toThrow("Computer input paused");
  expect(f.act).not.toHaveBeenCalled();
  await expect(f.invoke()).resolves.toEqual(screenshot);
  await expect(
    f.invoke({
      command: "computer.act",
      params: { action: "__take_control", executionId: logicalId },
      idempotencyKey: "takeover",
    }),
  ).resolves.toEqual({ ok: true });
  expect(f.desktop.takeControl).toHaveBeenCalledWith(
    JSON.stringify(["session-a", logicalId, "takeover"]),
  );
  expect(f.act).not.toHaveBeenCalled();
});
