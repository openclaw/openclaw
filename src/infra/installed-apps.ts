import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import pLimit from "p-limit";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const execFileAsync = promisify(execFile);
const PLIST_READ_CONCURRENCY = 8;
const PLIST_READ_TIMEOUT_MS = 2_000;

const SYSTEM_APP_NAMES = new Set([
  "Calendar",
  "Contacts",
  "FaceTime",
  "Home",
  "Mail",
  "Maps",
  "Messages",
  "Music",
  "Notes",
  "Photos",
  "Podcasts",
  "Reminders",
  "Shortcuts",
]);

export type InstalledApp = {
  label: string;
  bundleId?: string;
  path: string;
  system: boolean;
};

export type InstalledAppsResult =
  | { status: "ok"; apps: InstalledApp[] }
  | { status: "unsupported"; apps: [] };

function isBackupishBundle(label: string): boolean {
  return (
    /(?:^|[\s._-])(?:backup|previous|rollback)(?:[\s._-]|$)/i.test(label) ||
    /(?:^|[\s._-])pre-[\p{L}\p{N}._-]+$/iu.test(label)
  );
}

async function listAppPaths(
  root: string,
  system: boolean,
): Promise<Array<{ path: string; system: boolean }>> {
  const { entries } = await walkDirectory(root, {
    maxDepth: 1,
    symlinks: "follow",
    include: (entry) => {
      if (entry.kind !== "directory" || !entry.name.toLowerCase().endsWith(".app")) {
        return false;
      }
      const label = entry.name.slice(0, -4);
      return !isBackupishBundle(label) && (!system || SYSTEM_APP_NAMES.has(label));
    },
  });
  return entries.map((entry) => ({ path: entry.path, system }));
}

async function readBundleIdWithPlutil(appPath: string): Promise<string | undefined> {
  try {
    const plistPath = path.join(appPath, "Contents", "Info.plist");
    const { stdout } = await execFileAsync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleIdentifier", "raw", "-expect", "string", plistPath],
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024,
        timeout: resolveTimeoutMs("infra.plist-read", PLIST_READ_TIMEOUT_MS),
      },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function scanInstalledApps(): Promise<InstalledAppsResult> {
  if (process.platform !== "darwin") {
    return { status: "unsupported", apps: [] };
  }

  const appPaths = (
    await Promise.all([
      listAppPaths("/Applications", false),
      listAppPaths(path.join(os.homedir(), "Applications"), false),
      listAppPaths("/System/Applications", true),
    ])
  ).flat();
  const limit = pLimit(PLIST_READ_CONCURRENCY);
  const apps = await Promise.all(
    appPaths.map((entry) =>
      limit(async (): Promise<InstalledApp> => {
        const bundleId = await readBundleIdWithPlutil(entry.path);
        return {
          label: path.basename(entry.path, ".app"),
          ...(bundleId ? { bundleId } : {}),
          path: entry.path,
          system: entry.system,
        };
      }),
    ),
  );
  return {
    status: "ok",
    apps: apps.toSorted(
      (left, right) =>
        left.label.localeCompare(right.label, "en", { sensitivity: "base" }) ||
        left.path.localeCompare(right.path),
    ),
  };
}
