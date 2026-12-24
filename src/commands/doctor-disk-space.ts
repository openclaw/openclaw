import os from "node:os";
import { formatByteSize } from "@openclaw/normalization-core";
import { note } from "../../packages/terminal-core/src/note.js";
import { resolveStateDir } from "../config/paths.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { tryReadDiskSpace } from "../infra/disk-space.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { shortenHomePath } from "../utils.js";

const DISK_SPACE_CHECK_ID = "core/doctor/disk-space";

const CRITICAL_BYTES = 100 * 1024 * 1024;

const WARNING_BYTES = 500 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (bytes < 0 || !Number.isFinite(bytes)) {
    return "unknown";
  }
  return formatByteSize(bytes, {
    style: "legacy-binary",
    maxUnit: "giga",
    separator: " ",
    fractionDigits: (_value, unit) => (unit === "byte" ? null : unit === "giga" ? 1 : 0),
    floorUnits: ["kilo", "mega"],
  });
}

function collectDiskSpaceWarnings(env: NodeJS.ProcessEnv) {
  const homedir = () => resolveRequiredHomeDir(env, os.homedir);
  const stateDir = resolveStateDir(env, homedir);

  const snapshot = tryReadDiskSpace(stateDir);
  if (!snapshot || !(snapshot.availableBytes < WARNING_BYTES)) {
    return null;
  }

  const displayStateDir = shortenHomePath(stateDir);
  const { availableBytes } = snapshot;
  const displayFreeSpace = formatBytes(availableBytes);
  const critical = availableBytes < CRITICAL_BYTES;
  return {
    critical,
    stateDir,
    displayFreeSpace,
    message: critical
      ? `CRITICAL: only ${displayFreeSpace} free on the partition containing ${displayStateDir}.`
      : `Low disk space: ${displayFreeSpace} free on the partition containing ${displayStateDir}.`,
    details: critical
      ? [
          "Config writes, chat history, and log rotation may fail silently.",
          "Free up disk space immediately to avoid data loss.",
        ]
      : ["Consider freeing space to prevent future config/session write failures."],
  };
}

export function collectDiskSpaceHealthFindings(
  env: NodeJS.ProcessEnv = process.env,
): readonly HealthFinding[] {
  const result = collectDiskSpaceWarnings(env);
  if (!result) {
    return [];
  }

  return [
    {
      checkId: DISK_SPACE_CHECK_ID,
      severity: result.critical ? "error" : "warning",
      message: result.message,
      path: result.stateDir,
      target: result.displayFreeSpace,
      requirement: result.critical ? "critical-free-space" : "low-free-space",
      fixHint: result.details.join(" "),
    },
  ];
}

export function noteDiskSpace(): void {
  const result = collectDiskSpaceWarnings(process.env);
  if (!result) {
    return;
  }

  note([result.message, ...result.details].map((line) => `- ${line}`).join("\n"), "Disk space");
}
