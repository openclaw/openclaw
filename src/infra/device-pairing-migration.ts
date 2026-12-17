import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { preserveLegacyDesktopStreamOptOut } from "./device-pairing-node-desktop-migration.js";
import { withPairedDeviceRecords, type PairedDevice } from "./device-pairing.js";
import {
  archiveLegacyPairingFile,
  coercePairingStateRecord,
  readJsonIfExists,
  resolvePairingPaths,
} from "./pairing-files.js";
import { canAccess } from "./path-existence.js";

type LegacyDevicePairingMigrationResult = {
  imported: number;
  skippedExisting: number;
};

const SQLITE_TEXT_FIELDS = [
  "displayName",
  "operatorLabel",
  "platform",
  "deviceFamily",
  "clientId",
  "clientMode",
  "browserOrigin",
  "role",
  "remoteIp",
  "approvedVia",
  "lastSeenReason",
] as const satisfies readonly (keyof PairedDevice)[];

function normalizeLegacyPairedDevice(
  record: PairedDevice,
): { device: PairedDevice; omittedFields: number } | null {
  if (!isRecord(record)) {
    return null;
  }
  if (
    typeof record.publicKey !== "string" ||
    !record.publicKey.trim() ||
    !Number.isSafeInteger(record.createdAtMs) ||
    !Number.isSafeInteger(record.approvedAtMs)
  ) {
    return null;
  }

  const device = { ...record };
  let omittedFields = 0;
  if (device.lastSeenAtMs !== undefined && !Number.isSafeInteger(device.lastSeenAtMs)) {
    delete device.lastSeenAtMs;
    omittedFields += 1;
  }
  for (const field of SQLITE_TEXT_FIELDS) {
    if (device[field] !== undefined && typeof device[field] !== "string") {
      delete device[field];
      omittedFields += 1;
    }
  }
  return { device, omittedFields };
}

export async function migrateLegacyDevicePairingStore(params?: {
  baseDir?: string;
  cfg?: OpenClawConfig;
  log?: { info: (message: string) => void; warn: (message: string) => void };
}): Promise<LegacyDevicePairingMigrationResult | null> {
  const { dir, pendingPath, pairedPath } = resolvePairingPaths(params?.baseDir, "devices");
  const bootstrapPath = path.join(dir, "bootstrap.json");
  const pairedRaw = await readJsonIfExists<unknown>(pairedPath);
  const hasTransientFiles = (await canAccess(pendingPath)) || (await canAccess(bootstrapPath));
  if (pairedRaw == null && !hasTransientFiles) {
    return null;
  }

  const legacyPaired = coercePairingStateRecord<PairedDevice>(pairedRaw);
  let imported = 0;
  let skippedExisting = 0;
  let skippedInvalid = 0;
  let omittedInvalidFields = 0;
  if (Object.keys(legacyPaired).length > 0) {
    await withPairedDeviceRecords(params?.baseDir, (pairedByDeviceId) => {
      for (const [rawDeviceId, record] of Object.entries(legacyPaired)) {
        const deviceId = rawDeviceId.trim();
        if (!deviceId) {
          skippedInvalid += 1;
          continue;
        }
        if (pairedByDeviceId[deviceId]) {
          skippedExisting += 1;
          continue;
        }
        const normalized = normalizeLegacyPairedDevice(record);
        if (!normalized) {
          skippedInvalid += 1;
          continue;
        }
        omittedInvalidFields += normalized.omittedFields;
        const device = { ...normalized.device, deviceId };
        preserveLegacyDesktopStreamOptOut(device, params?.cfg ?? {}, Date.now());
        pairedByDeviceId[deviceId] = device;
        imported += 1;
      }
      return { value: undefined, persist: imported > 0 };
    });
  }

  if (skippedInvalid > 0) {
    params?.log?.warn(
      `device pairing store migration skipped ${skippedInvalid} invalid paired record(s)`,
    );
  }
  if (omittedInvalidFields > 0) {
    params?.log?.warn(
      `device pairing store migration omitted ${omittedInvalidFields} invalid optional field(s)`,
    );
  }

  await Promise.all([
    archiveLegacyPairingFile(pairedPath),
    archiveLegacyPairingFile(pendingPath),
    archiveLegacyPairingFile(bootstrapPath),
  ]);
  const result = { imported, skippedExisting };
  params?.log?.info(
    `device pairing store migrated to SQLite: imported ${imported} paired device(s), kept ${skippedExisting} existing record(s)`,
  );
  return result;
}
