import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { stateDirectoryEnvironmentKeys } from "../config/state-dir.js";
import { execFileUtf8 } from "./exec-file.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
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

export function usesHostFilesystem(values: unknown[]) {
  const types = Object.values(SYSTEMD_FILESYSTEM_MAPPINGS);
  return (
    values.length === types.length &&
    values.every((v, i) => (types[i] === "s" ? v === "" : Array.isArray(v) && v.length === 0))
  );
}

const stateKeys = new Set<string>([...stateDirectoryEnvironmentKeys, "OPENCLAW_CONFIG_PATH"]);

export async function readSystemdStateEnvironment(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
  systemScope: boolean,
): Promise<Record<string, string> | null> {
  try {
    const isolation = await query(
      [
        "get-property",
        destination,
        unitPath,
        "org.freedesktop.systemd1.Service",
        "PAMName",
        ...Object.keys(SYSTEMD_FILESYSTEM_MAPPINGS),
        "PrivateTmp",
        "ProtectHome",
        "PassEnvironment",
      ],
      ["s", ...Object.values(SYSTEMD_FILESYSTEM_MAPPINGS), "b", "s", "as"],
    );
    const passEnvironment = isolation?.[11];
    if (
      isolation?.length !== 12 ||
      isolation[0] !== "" ||
      !usesHostFilesystem(isolation.slice(1, 9)) ||
      isolation[9] !== false ||
      (isolation[10] !== "no" && isolation[10] !== "read-only") ||
      !isStringArray(passEnvironment) ||
      (systemScope && passEnvironment.some((name) => stateKeys.has(name)))
    ) {
      return null;
    }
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
    if (!isStringArray(managerEnvironment)) {
      return null;
    }
    const inherited: Record<string, string> = {};
    for (const assignment of managerEnvironment) {
      const separator = assignment.indexOf("=");
      if (separator <= 0) {
        return null;
      }
      const key = assignment.slice(0, separator);
      if (stateKeys.has(key)) {
        if (systemScope) {
          return null;
        }
        inherited[key] = assignment.slice(separator + 1);
      } else if (
        !systemScope &&
        /^(?:NODE_OPTIONS|OPENCLAW_WRAPPER|OPENCLAW_CONTAINER)=.+/u.test(assignment)
      ) {
        return null;
      }
    }
    return inherited;
  } catch (error) {
    assertServiceInspectionFallbackAllowed(error);
    return null;
  }
}
