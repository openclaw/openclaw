import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { execFileUtf8 } from "./exec-file.js";
import { parseSystemdManagerVersion, type SystemdBusQuery } from "./systemd-bus-query.js";

export function isSystemdHostStateDirectiveSafe(directive: string, value: string): boolean {
  if (!value) {
    return true;
  }
  if (directive === "PrivateTmp") {
    return /^(?:no|false|off|0)$/i.test(value);
  }
  if (directive === "ProtectHome") {
    return /^(?:no|false|off|0|read-only)$/i.test(value);
  }
  return ![
    "PAMName",
    "RootDirectory",
    "RootImage",
    "BindPaths",
    "BindReadOnlyPaths",
    "TemporaryFileSystem",
    "MountImages",
    "ExtensionImages",
    "ExtensionDirectories",
  ].includes(directive);
}

export async function readSystemdAccountHome(user: string): Promise<string | undefined> {
  try {
    const key = user || "0";
    const result = await execFileUtf8("/usr/bin/getent", ["passwd", key], { timeout: 1_000 });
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

export async function canResolveSystemdStateFromHost(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
  scope: "user" | "system",
  emptyServiceProperties?: (
    unitPath: string,
    properties: Array<[string, string]>,
  ) => Promise<boolean>,
): Promise<boolean> {
  try {
    const manager = await query(
      [
        "get-property",
        destination,
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "Version",
        ...(scope === "system" ? ["Environment"] : []),
      ],
      scope === "system" ? ["s", "as"] : ["s"],
    );
    const version = parseSystemdManagerVersion(manager?.[0]);
    if (!version || manager?.length !== (scope === "system" ? 2 : 1)) {
      return false;
    }
    const mounts: Array<[string, string]> = [
      ["BindPaths", "a(ssbt)"],
      ["BindReadOnlyPaths", "a(ssbt)"],
      ["TemporaryFileSystem", "a(ss)"],
    ];
    if (version >= 247) {
      mounts.push(["MountImages", "a(ssba(ss))"]);
    }
    if (version >= 248) {
      mounts.push(["ExtensionImages", "a(sba(ss))"]);
    }
    if (version >= 251) {
      mounts.push(["ExtensionDirectories", "as"]);
    }
    if (emptyServiceProperties) {
      if (!(await emptyServiceProperties(unitPath, mounts))) {
        return false;
      }
      mounts.length = 0;
    }
    const isolation = await query(
      [
        "get-property",
        destination,
        unitPath,
        "org.freedesktop.systemd1.Service",
        "PAMName",
        "RootDirectory",
        "RootImage",
        ...mounts.map(([name]) => name),
        "PrivateTmp",
        "ProtectHome",
        "PassEnvironment",
      ],
      ["s", "s", "s", ...mounts.map(([, signature]) => signature), "b", "s", "as"],
    );
    const managerEnvironment = manager?.[1];
    const selectsState = (value: string) =>
      /^(?:HOME|USERPROFILE|OPENCLAW_(?:HOME|STATE_DIR|PROFILE|CONFIG_PATH))(?:=|$)/u.test(value);
    const mountEnd = 3 + mounts.length;
    const passEnvironment = isolation?.[mountEnd + 2];
    return (
      isolation?.length === mountEnd + 3 &&
      isolation.slice(0, 3).every((value) => value === "") &&
      isolation.slice(3, mountEnd).every((value) => Array.isArray(value) && value.length === 0) &&
      isolation[mountEnd] === false &&
      (isolation[mountEnd + 1] === "no" || isolation[mountEnd + 1] === "read-only") &&
      isStringArray(passEnvironment) &&
      (scope === "user" ||
        (!passEnvironment.some(selectsState) &&
          isStringArray(managerEnvironment) &&
          !managerEnvironment.some(selectsState)))
    );
  } catch {
    return false;
  }
}
