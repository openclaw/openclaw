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
  ] as const)("reads %s", (_name, supplies, expected) => {
    expect(linuxSysfs(supplies)).toBe(expected);
  });

  it.each([
    ["[source] sink", "USBC000:00", "battery"],
    ["source [sink]", "USBC000:00", "ac"],
    ["[source] sink", "other-controller", "ac"],
  ] as const)(
    "reads a USB supply through a port with role %s on %s as %s",
    (powerRole, portDevice, expected) => {
      expect(
        linuxSysfs(
          { usb: { type: "USB", online: "1", device: "USBC000:00" }, BAT0: DISCHARGING },
          { port0: { device: portDevice, powerRole } },
        ),
      ).toBe(expected);
    },
  );

  it("fails the reading when the supply list cannot be read", () => {
    const dir = tempDirs.make("host-power-");
    const spy = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    expect(() => readLinuxPowerSource(dir)).toThrow("EIO");
    spy.mockRestore();
  });
});

it.each([
  [parsePmsetPowerSource, "Now drawing from 'AC Power'\n -InternalBattery-0\t100%;\n", "ac"],
  [parsePmsetPowerSource, "Now drawing from 'Battery Power'\n", "battery"],
  [parsePmsetPowerSource, "Now drawing from 'UPS Power'\n", "battery"],
  [parsePmsetPowerSource, "", undefined],
  [parseWindowsPowerLineStatus, "Online\r\n", "ac"],
  [parseWindowsPowerLineStatus, "Offline\r\n", "battery"],
  [parseWindowsPowerLineStatus, "Unknown\r\n", undefined],
] as const)("reads power command output (%#)", (parse, output, expected) => {
  expect(parse(output)).toBe(expected);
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

  it.each<[string, () => ReturnType<HostPowerSourceReader>]>([
    ["reports no battery", () => undefined],
    ["rejects", () => Promise.reject(new Error("pmset timed out"))],
  ])(
    "returns to ac after battery when a reading %s, tells listeners once, and reads again",
    async (_name, nextReading) => {
      vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
      let read: () => ReturnType<HostPowerSourceReader> = () => "battery";
      const monitor = createHostPowerMonitor(() => read(), 1_000);
      const stopFailing = monitor.subscribe(() => {
        throw new Error("listener failed");
      });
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
        stopFailing();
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
});
