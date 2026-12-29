import path from "node:path";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { execFileUtf8 } from "./exec-file.js";
import type { GatewayServiceEnv } from "./service-types.js";
import type { SystemdBusQuery } from "./systemd-bus-query.js";

export async function readSystemdAccountHome(
  user: string,
  env: GatewayServiceEnv,
  remainingMs = Infinity,
): Promise<string | undefined> {
  try {
    const timeout = Math.min(
      resolveTimeoutMs(
        "daemon.systemd-service-account-command.service-account-name",
        1_000,
        undefined,
        env,
      ),
      Math.floor(remainingMs),
    );
    if (timeout < 1) {
      return undefined;
    }
    const key = user || "0";
    const result = await execFileUtf8("/usr/bin/getent", ["passwd", key], {
      timeout,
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

export async function canResolveSystemdStateFromHost(
  query: SystemdBusQuery,
  destination: string,
  unitPath: string,
): Promise<boolean> {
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
