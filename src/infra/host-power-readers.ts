/** Platform readings of the power source. Undefined: no battery or no source reported. */
import fs from "node:fs";
import path from "node:path";
import { isMissingPathError } from "./errno.js";
import type { HostPowerSource } from "./host-power-monitor.js";

// Only a missing entry means "not reported". Any other read error (EIO, EACCES) throws, so the
// reading fails as a whole and counts as unknown ("ac") instead of a guess such as "Discharging".
function readSysfsValue(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return undefined;
  }
}

function listDirectory(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return [];
  }
}

// A USB-C port that powers another device also reports itself online (systemd #21988).
function isUsbPowerSink(supply: string, typecDir: string): boolean {
  let parent: string;
  try {
    parent = fs.realpathSync(path.join(supply, "device"));
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    return false;
  }
  let foundSource = false;
  for (const name of listDirectory(typecDir)) {
    let port: string;
    try {
      port = fs.realpathSync(path.join(typecDir, name));
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      continue;
    }
    if (!port.startsWith(`${parent}${path.sep}`)) {
      continue;
    }
    const role = readSysfsValue(path.join(port, "power_role"));
    if (role?.includes("[sink]")) {
      return true;
    }
    foundSource ||= role?.includes("[source]") === true;
  }
  return !foundSource;
}

/**
 * Linux power_supply class, with the rules of systemd's on_ac_power(): an online
 * non-battery supply means AC, otherwise a discharging system battery means battery.
 */
export function readLinuxPowerSource(
  powerSupplyDir = "/sys/class/power_supply",
  typecDir = "/sys/class/typec",
): HostPowerSource | undefined {
  let batteryDischarging = false;
  for (const name of listDirectory(powerSupplyDir)) {
    const supply = path.join(powerSupplyDir, name);
    const type = readSysfsValue(path.join(supply, "type"));
    if (type === "Battery") {
      // Peripheral batteries (mouse, headset) report scope "Device"; a missing
      // status counts as discharging, as in systemd.
      batteryDischarging ||=
        readSysfsValue(path.join(supply, "scope")) !== "Device" &&
        readSysfsValue(path.join(supply, "present")) !== "0" &&
        (readSysfsValue(path.join(supply, "status")) ?? "Discharging") === "Discharging";
      continue;
    }
    // A supply with scope "Device" belongs to a peripheral (a USB hub, a dock's battery), not
    // to this computer.
    if (
      !type ||
      readSysfsValue(path.join(supply, "scope")) === "Device" ||
      (type === "USB" && !isUsbPowerSink(supply, typecDir))
    ) {
      continue;
    }
    // 1 and 2 are both online (fixed and programmable supplies).
    if (Number(readSysfsValue(path.join(supply, "online"))) > 0) {
      return "ac";
    }
  }
  return batteryDischarging ? "battery" : undefined;
}

/** macOS `pmset -g ps`: "Now drawing from 'AC Power'" (or 'Battery Power', 'UPS Power'). */
export function parsePmsetPowerSource(output: string): HostPowerSource | undefined {
  const source = /^Now drawing from '([^'\n]*)'/mu.exec(output)?.[1];
  if (source === "AC Power") {
    return "ac";
  }
  return source === "Battery Power" || source === "UPS Power" ? "battery" : undefined;
}

/** Windows AC line status from GetSystemPowerStatus; desktops report Online. */
export function parseWindowsPowerLineStatus(output: string): HostPowerSource | undefined {
  const status = output.trim();
  if (status === "Online") {
    return "ac";
  }
  return status === "Offline" ? "battery" : undefined;
}
