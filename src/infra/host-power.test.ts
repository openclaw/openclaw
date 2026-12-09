import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createHostPowerMonitor,
  type HostPowerSource,
  type HostPowerSourceReader,
} from "./host-power-monitor.js";
import {
  parsePmsetPowerSource,
  parseWindowsPowerLineStatus,
  readLinuxPowerSource,
} from "./host-power-readers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type SysfsSupply = Record<string, string>;

/** Lays out power_supply and typec class entries the way sysfs links them to devices. */
function linuxSysfs(
  supplies: Record<string, SysfsSupply>,
  typecPorts: Record<string, { device: string; powerRole: string }> = {},
) {
  const root = tempDirs.make("host-power-");
  const powerSupplyDir = path.join(root, "class", "power_supply");
  const typecDir = path.join(root, "class", "typec");
  fs.mkdirSync(powerSupplyDir, { recursive: true });
  fs.mkdirSync(typecDir, { recursive: true });
  for (const [name, { device, ...attributes }] of Object.entries(supplies)) {
    const supplyDir = path.join(powerSupplyDir, name);
    fs.mkdirSync(supplyDir);
    for (const [attribute, value] of Object.entries(attributes)) {
      fs.writeFileSync(path.join(supplyDir, attribute), `${value}\n`);
    }
    if (device) {
      const deviceDir = path.join(root, "devices", device);
      fs.mkdirSync(deviceDir, { recursive: true });
      fs.symlinkSync(deviceDir, path.join(supplyDir, "device"), "junction");
    }
  }
  for (const [name, { device, powerRole }] of Object.entries(typecPorts)) {
    const portDir = path.join(root, "devices", device, "typec", name);
    fs.mkdirSync(portDir, { recursive: true });
    fs.writeFileSync(path.join(portDir, "power_role"), `${powerRole}\n`);
    fs.symlinkSync(portDir, path.join(typecDir, name), "junction");
  }
  return readLinuxPowerSource(powerSupplyDir, typecDir);
}

const MAINS_OFFLINE = { type: "Mains", online: "0" };
const DISCHARGING = { type: "Battery", status: "Discharging", scope: "System", present: "1" };

describe("readLinuxPowerSource", () => {
  it.each([
    ["a desktop without power supplies", {}, undefined],
    ["a charging laptop", { AC: { type: "Mains", online: "1" }, BAT0: { type: "Battery" } }, "ac"],
    ["a laptop on battery", { AC: MAINS_OFFLINE, BAT0: DISCHARGING }, "battery"],
    ["a programmable supply", { PD: { type: "Mains", online: "2" }, BAT0: DISCHARGING }, "ac"],
    ["a battery without status", { BAT0: { type: "Battery" } }, "battery"],
    ["only a mouse battery", { hid: { ...DISCHARGING, scope: "Device" } }, undefined],
    ["a removed battery", { AC: MAINS_OFFLINE, BAT1: { ...DISCHARGING, present: "0" } }, undefined],
    [
      "a battery on charge hold",
      { AC: MAINS_OFFLINE, BAT0: { type: "Battery", status: "Not charging" } },
      undefined,
    ],
    ["a supply without a type", { odd: { online: "1" }, BAT0: DISCHARGING }, "battery"],
  ] as const)("reads %s", (_name, supplies, expected) => {
    expect(linuxSysfs(supplies)).toBe(expected);
  });

  it("reads a missing power_supply directory as no battery", () => {
    expect(readLinuxPowerSource(path.join(tempDirs.make("host-power-"), "missing"))).toBe(
      undefined,
    );
  });

  const usbSupply = { type: "USB", online: "1", device: "USBC000:00" };
  it.each([
    ["ignores a port that powers another device", "[source] sink", "battery"],
    ["counts a port that charges this computer", "source [sink]", "ac"],
  ] as const)("%s", (_name, powerRole, expected) => {
    expect(
      linuxSysfs(
        { "ucsi-source-psy-USBC000:001": usbSupply, BAT0: DISCHARGING },
        { port0: { device: "USBC000:00", powerRole } },
      ),
    ).toBe(expected);
  });

  it("counts a USB supply whose ports report no power role as a sink", () => {
    expect(
      linuxSysfs(
        { usb: usbSupply, BAT0: DISCHARGING },
        { port1: { device: "other-controller", powerRole: "[source] sink" } },
      ),
    ).toBe("ac");
  });

  it("ignores a USB supply without a parent device", () => {
    expect(linuxSysfs({ usb: { type: "USB", online: "1" }, BAT0: DISCHARGING })).toBe("battery");
  });

  // sysfs lists supplies and ports in no fixed order, so each mix is laid out both ways.
  const FULL = { ...DISCHARGING, status: "Full" };
  it.each([
    [DISCHARGING, FULL],
    [FULL, DISCHARGING],
  ])("reads battery when either of two system batteries discharges (%#)", (bat0, bat1) => {
    expect(linuxSysfs({ BAT0: bat0, BAT1: bat1 })).toBe("battery");
  });

  it.each([
    ["[source] sink", "source [sink]"],
    ["source [sink]", "[source] sink"],
  ])("reads ac when either port of a controller charges (%s, %s)", (role0, role1) => {
    expect(
      linuxSysfs(
        { USB: { type: "USB", online: "1", device: "USBC" }, BAT0: DISCHARGING },
        {
          port0: { device: "USBC", powerRole: role0 },
          port1: { device: "USBC", powerRole: role1 },
        },
      ),
    ).toBe("ac");
  });

  it("ignores an online supply that belongs to a device", () => {
    expect(
      linuxSysfs({
        hub: { type: "USB", scope: "Device", online: "1", device: "hub" },
        BAT0: DISCHARGING,
      }),
    ).toBe("battery");
  });

  // Only a missing entry means "not reported"; any other error fails the whole reading.
  it.each([
    ["a battery's status", "readFileSync", path.join("BAT0", "status")],
    ["the supply list", "readdirSync", "power_supply"],
    ["a USB supply's device link", "realpathSync", path.join("USB", "device")],
    ["a Type-C port's link", "realpathSync", path.join("typec", "port0")],
  ] as const)("fails the reading when %s cannot be read", (_name, method, failing) => {
    const original: (file: fs.PathLike, ...rest: unknown[]) => unknown = fs[method].bind(
      fs,
    ) as never;
    const spy = vi.spyOn(fs, method).mockImplementation(((
      file: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (String(file).endsWith(failing)) {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      return original(file, ...rest);
    }) as never);
    try {
      expect(() =>
        linuxSysfs(
          { USB: { type: "USB", online: "1", device: "USBC" }, BAT0: DISCHARGING },
          { port0: { device: "USBC", powerRole: "[source] sink" } },
        ),
      ).toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("power source command output", () => {
  it.each([
    ["Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t100%; charged;\n", "ac"],
    ["Now drawing from 'Battery Power'\n -InternalBattery-0\t97%; discharging;\n", "battery"],
    ["Now drawing from 'UPS Power'\n", "battery"],
    ["Now drawing from 'AC Power'\n", "ac"],
    ["", undefined],
  ] as const)("reads pmset output %j", (output, expected) => {
    expect(parsePmsetPowerSource(output)).toBe(expected);
  });

  it("reads 100 KB of pmset output in bounded time", () => {
    const output = `${"drawing from '".repeat(7_400)}\nNow drawing from 'Battery Power'\n`;
    expect(output.length).toBeGreaterThan(100 * 1024);
    const startedAt = performance.now();
    expect(parsePmsetPowerSource(output)).toBe("battery");
    expect(performance.now() - startedAt).toBeLessThan(200);
  });

  it.each([
    ["Online\r\n", "ac"],
    ["Offline\r\n", "battery"],
    ["Unknown\r\n", undefined],
    ["", undefined],
  ] as const)("reads Windows power line status %j", (output, expected) => {
    expect(parseWindowsPowerLineStatus(output)).toBe(expected);
  });
});

describe("createHostPowerMonitor", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers ac until the first command reading returns, with one read in flight", async () => {
    let finishRead: (source: HostPowerSource) => void = () => {};
    const read = vi.fn<HostPowerSourceReader>(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const monitor = createHostPowerMonitor(read, 60_000);
    expect(monitor.get()).toBe("ac");
    expect(monitor.get()).toBe("ac");
    expect(read).toHaveBeenCalledTimes(1);
    finishRead("battery");
    await vi.waitFor(() => expect(monitor.get()).toBe("battery"));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reuses a reading until it is older than the refresh time", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const read = vi.fn<HostPowerSourceReader>(() => "battery");
    const monitor = createHostPowerMonitor(read, 60_000);
    expect(monitor.get()).toBe("battery");
    vi.advanceTimersByTime(59_999);
    monitor.get();
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    monitor.get();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => ReturnType<HostPowerSourceReader>]>([
    ["reports no battery", () => undefined],
    [
      "throws",
      () => {
        throw new Error("sysfs unreadable");
      },
    ],
    ["rejects", () => Promise.reject(new Error("pmset timed out"))],
  ])(
    "returns to ac after battery when a reading %s, tells listeners once, and reads again",
    async (_name, nextReading) => {
      vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
      let read: () => ReturnType<HostPowerSourceReader> = () => "battery";
      const monitor = createHostPowerMonitor(() => read(), 1_000);
      const listener = vi.fn();
      const stop = monitor.subscribe(listener);
      try {
        expect(monitor.get()).toBe("battery");
        read = nextReading;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(monitor.get()).toBe("ac");
        expect(listener).toHaveBeenCalledExactlyOnceWith("ac");
        read = () => "battery";
        await vi.advanceTimersByTimeAsync(1_000);
        expect(listener).toHaveBeenLastCalledWith("battery");
      } finally {
        stop();
      }
    },
  );

  it("takes a new reading for readCurrent instead of the cached one", async () => {
    let source: HostPowerSource = "battery";
    const read = vi.fn<HostPowerSourceReader>(() => source);
    const monitor = createHostPowerMonitor(read, 60_000);
    expect(monitor.get()).toBe("battery");
    source = "ac";
    expect(monitor.get()).toBe("battery");
    await expect(monitor.readCurrent()).resolves.toBe("ac");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("answers readCurrent with the reading already in progress", async () => {
    const reading = Promise.withResolvers<HostPowerSource>();
    const read = vi.fn<HostPowerSourceReader>(() => reading.promise);
    const monitor = createHostPowerMonitor(read, 60_000);
    expect(monitor.get()).toBe("ac");
    const current = monitor.readCurrent();
    reading.resolve("battery");
    await expect(current).resolves.toBe("battery");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("refreshes command readings while any listener stays, and again for a later one", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    let source: HostPowerSource = "battery";
    const read = vi.fn<HostPowerSourceReader>(async () => source);
    const monitor = createHostPowerMonitor(read, 1_000);
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = monitor.subscribe(first);
    const stopSecond = monitor.subscribe(second);
    await Promise.resolve();
    expect(first).toHaveBeenCalledWith("battery");
    stopFirst();
    source = "ac";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(second).toHaveBeenLastCalledWith("ac");
    stopSecond();
    const reads = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalledTimes(reads);
    const later = vi.fn();
    const stopLater = monitor.subscribe(later);
    source = "battery";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(later).toHaveBeenLastCalledWith("battery");
    stopLater();
  });

  it("does not keep a one-shot process alive for the next reading", () => {
    const intervals = vi.spyOn(globalThis, "setInterval");
    const stop = createHostPowerMonitor(() => "ac").subscribe(() => {});
    try {
      expect(intervals.mock.results.at(-1)?.value.hasRef()).toBe(false);
    } finally {
      stop();
      intervals.mockRestore();
    }
  });

  it("does not call a new listener for the reading taken while it subscribes", () => {
    const monitor = createHostPowerMonitor(() => "battery", 60_000);
    const listener = vi.fn();
    const unsubscribe = monitor.subscribe(listener);
    expect(listener).not.toHaveBeenCalled();
    expect(monitor.get()).toBe("battery");
    unsubscribe();
  });

  it("refreshes while subscribed and tells listeners about changes only", () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    let source: HostPowerSource = "ac";
    const read = vi.fn<HostPowerSourceReader>(() => source);
    const monitor = createHostPowerMonitor(read, 60_000);
    const failing = vi.fn(() => {
      throw new Error("listener failed");
    });
    const listener = vi.fn();
    const stopFailing = monitor.subscribe(failing);
    const stopListener = monitor.subscribe(listener);
    vi.advanceTimersByTime(60_000);
    expect(listener).not.toHaveBeenCalled();
    source = "battery";
    vi.advanceTimersByTime(60_000);
    expect(failing).toHaveBeenCalledWith("battery");
    expect(listener).toHaveBeenCalledWith("battery");
    stopListener();
    stopFailing();
    const reads = read.mock.calls.length;
    source = "ac";
    vi.advanceTimersByTime(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
