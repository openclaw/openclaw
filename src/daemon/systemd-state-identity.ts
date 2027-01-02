import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { execFileUtf8 } from "./exec-file.js";
import { SystemdUnsupportedPropertyError } from "./service-inspection-error.js";
import type { SystemdBusQuery } from "./systemd-bus-query.js";

export async function readSystemdAccountHome(
  user: string,
  remainingMs = Infinity,
): Promise<string | undefined> {
  try {
    const key = user || "0";
    const result = await execFileUtf8("/usr/bin/getent", ["passwd", key], {
      timeout: Math.min(1_000, remainingMs),
    });
    const fields = result.stdout.trim().split(":");
    const name = fields[0];
    const uid = fields[2];
    const home = fields[5];
    return result.code === 0 &&
      result.termination === "exit" &&
      fields.length === 7 &&
      (name === key || (/^\d+$/u.test(key) && uid === key)) &&
      home &&
      path.posix.isAbsolute(home)
      ? home
      : undefined;
  } catch {
    return undefined;
  }
}

export const SYSTEMD_FILESYSTEM_MAPPINGS = {
  RootDirectory: "s",
  RootImage: "s",
  BindPaths: "a(ssbt)",
  BindReadOnlyPaths: "a(ssbt)",
  TemporaryFileSystem: "a(ss)",
  MountImages: "a(ssba(ss))",
  ExtensionImages: "a(sba(ss))",
  ExtensionDirectories: "as",
};

// Extension properties are not implemented by every supported manager
// (systemd 249 lacks ExtensionDirectories), so each is read on its own: an
// unsupported name cannot be set on that manager, while a supported one keeps
// its value.
const EXTENSION_ISOLATION_PROPERTIES = [
  ["MountImages", SYSTEMD_FILESYSTEM_MAPPINGS.MountImages],
  ["ExtensionImages", SYSTEMD_FILESYSTEM_MAPPINGS.ExtensionImages],
  ["ExtensionDirectories", SYSTEMD_FILESYSTEM_MAPPINGS.ExtensionDirectories],
] as const;
const CORE_ISOLATION_PROPERTIES = [
  ["PAMName", "s"],
  ["RootDirectory", SYSTEMD_FILESYSTEM_MAPPINGS.RootDirectory],
  ["RootImage", SYSTEMD_FILESYSTEM_MAPPINGS.RootImage],
  ["BindPaths", SYSTEMD_FILESYSTEM_MAPPINGS.BindPaths],
  ["BindReadOnlyPaths", SYSTEMD_FILESYSTEM_MAPPINGS.BindReadOnlyPaths],
  ["TemporaryFileSystem", SYSTEMD_FILESYSTEM_MAPPINGS.TemporaryFileSystem],
  ["PrivateTmp", "b"],
  ["ProtectHome", "s"],
  ["PassEnvironment", "as"],
] as const;

type IsolationProperty = readonly [name: string, signature: string];

export function usesHostFilesystem(values: unknown[]) {
  const types = Object.values(SYSTEMD_FILESYSTEM_MAPPINGS);
  return (
    values.length === types.length &&
    values.every((v, i) => (types[i] === "s" ? v === "" : Array.isArray(v) && v.length === 0))
  );
}

async function readIsolationProperties(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
  properties: readonly IsolationProperty[],
): Promise<unknown[] | null> {
  return await query(
    [
      "get-property",
      destination,
      unitPath,
      "org.freedesktop.systemd1.Service",
      ...properties.map(([name]) => name),
    ],
    properties.map(([, signature]) => signature),
  );
}

// A manager that does not implement a property rejects the read with
// SystemdUnsupportedPropertyError. Deadlines, access failures and bus failures
// stay fatal.
async function readExtensionIsolation(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
): Promise<unknown[] | null> {
  const values: unknown[] = [];
  for (const property of EXTENSION_ISOLATION_PROPERTIES) {
    try {
      const read = await readIsolationProperties(query, destination, unitPath, [property]);
      if (read?.length !== 1) {
        return null;
      }
      values.push(read[0]);
    } catch (error) {
      if (!(error instanceof SystemdUnsupportedPropertyError)) {
        throw error;
      }
      values.push([]);
    }
  }
  return values;
}

async function readIsolation(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
): Promise<unknown[] | null> {
  const core = await readIsolationProperties(
    query,
    destination,
    unitPath,
    CORE_ISOLATION_PROPERTIES,
  );
  if (core?.length !== CORE_ISOLATION_PROPERTIES.length) {
    return null;
  }
  const extensions = await readExtensionIsolation(query, destination, unitPath);
  if (!extensions) {
    return null;
  }
  return [
    core[0],
    core[1],
    core[2],
    core[3],
    core[4],
    core[5],
    ...extensions,
    core[6],
    core[7],
    core[8],
  ];
}

export async function canResolveSystemdStateFromHost(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
): Promise<boolean> {
  try {
    const isolation = await readIsolation(query, destination, unitPath);
    const managerEnvironment = (
      await query(
        [
          "get-property",
          destination,
          "/org/freedesktop/systemd1",
          "org.freedesktop.systemd1.Manager",
          "Environment",
        ],
        ["as"],
      )
    )?.[0];
    const selectsState = (value: string) =>
      /^(?:HOME|USERPROFILE|OPENCLAW_(?:HOME|STATE_DIR|PROFILE|CONFIG_PATH))(?:=|$)/u.test(value);
    const passEnvironment = isolation?.[11];
    return (
      isolation?.length === 12 &&
      isolation[0] === "" &&
      usesHostFilesystem(isolation.slice(1, 9)) &&
      isolation[9] === false &&
      (isolation[10] === "no" || isolation[10] === "read-only") &&
      isStringArray(passEnvironment) &&
      !passEnvironment.some(selectsState) &&
      isStringArray(managerEnvironment) &&
      !managerEnvironment.some(selectsState)
    );
  } catch {
    return false;
  }
}
