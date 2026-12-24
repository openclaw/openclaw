import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolveConfigPath } from "../../config/paths.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import {
  loadDeviceIdentityIfPresentAsync,
  loadOrCreateDeviceIdentityAsync,
} from "../../infra/device-identity-async.js";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../../state/config-machine-state-async.js";

async function localKey(configPath: string, create: boolean) {
  const identity = create
    ? await loadOrCreateDeviceIdentityAsync()
    : await loadDeviceIdentityIfPresentAsync();
  return (
    identity &&
    "desktop.computer." + sha256Hex(JSON.stringify([identity.deviceId, path.resolve(configPath)]))
  );
}

export async function hasComputerConsent(selection: string, configPath = resolveConfigPath()) {
  const key = await localKey(configPath, false);
  return key !== null && (await readConfigMachineStateAsync<unknown>(key)) === sha256Hex(selection);
}

export async function changeComputerConsent(
  configPath: string,
  allow: boolean,
  assertCurrent: () => void,
) {
  const key = await localKey(configPath, allow);
  const selection = allow ? randomUUID() : undefined;
  if (key) {
    assertCurrent();
    await writeConfigMachineStateAsync(key, selection ? sha256Hex(selection) : null);
  }
  return selection;
}
