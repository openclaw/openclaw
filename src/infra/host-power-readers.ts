import fs from "node:fs";
import path from "node:path";
import { isMissingPathError } from "./errno.js";
import type { HostPowerSource } from "./host-power-monitor.js";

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

// A USB-C port powering another device also reports online (systemd #21988).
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

/** Linux power_supply, following systemd on_ac_power(). */
export function readLinuxPowerSource(
  powerSupplyDir = "/sys/class/power_supply",
  typecDir = "/sys/class/typec",
): HostPowerSource | undefined {
  let batteryDischarging = false;
  for (const name of listDirectory(powerSupplyDir)) {
    const supply = path.join(powerSupplyDir, name);
    const type = readSysfsValue(path.join(supply, "type"));
    if (type === "Battery") {
      batteryDischarging ||=
        readSysfsValue(path.join(supply, "scope")) !== "Device" &&
        readSysfsValue(path.join(supply, "present")) !== "0" &&
        (readSysfsValue(path.join(supply, "status")) ?? "Discharging") === "Discharging";
      continue;
    }
    if (
      !type ||
      readSysfsValue(path.join(supply, "scope")) === "Device" ||
      (type === "USB" && !isUsbPowerSink(supply, typecDir))
    ) {
      continue;
    }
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
