import { createHash } from "node:crypto";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.js";
import { formatLocalDate, LOG_PREFIX, LOG_SUFFIX } from "./log-file-shared.js";
import { fileLogTransport } from "./logger-file-transport.js";

const ROLLING_LOG_FILE_RE = /^(openclaw(?:-[a-z0-9-]+)?)-(\d{4}-\d{2}-\d{2})\.log$/u;
const MAX_LOG_PROFILE_SEGMENT_LENGTH = 220;

export function resolveDefaultActiveLogFile(): string {
  if (process.env.VITEST === "true" && process.env.OPENCLAW_TEST_FILE_LOG === "1") {
    return path.join(
      process.cwd(),
      ".artifacts",
      "test-logs",
      `${LOG_PREFIX}-vitest-${process.pid}-${formatLocalDate(new Date())}${LOG_SUFFIX}`,
    );
  }
  return resolveDefaultRollingLogFileName();
}

function encodeLogProfileSegment(profile: string): string {
  let encoded = "";
  for (const char of profile) {
    if (/^[a-z0-9]$/u.test(char)) {
      encoded += char;
    } else if (char === "-") {
      encoded += "--";
    } else if (char === "_") {
      encoded += "-0";
    } else if (/^[A-Z]$/u.test(char)) {
      encoded += `-1${char.toLowerCase()}`;
    } else {
      encoded += `-2${char.codePointAt(0)?.toString(16) ?? "0"}-`;
    }
  }
  return encoded;
}

function resolveLogProfileSegment(): string | null {
  const profile = process.env.OPENCLAW_PROFILE?.trim();
  if (!profile || profile.toLowerCase() === "default") {
    return null;
  }
  const encoded = encodeLogProfileSegment(profile);
  if (encoded.length <= MAX_LOG_PROFILE_SEGMENT_LENGTH) {
    return encoded;
  }
  return `-3${createHash("sha256").update(profile).digest("hex")}`;
}

/** Captures today's default filename without qualifying a filesystem directory. */
export function resolveDefaultRollingLogFileName(): string {
  const date = new Date();
  const profileSegment = resolveLogProfileSegment();
  const profileSuffix = profileSegment ? `-${profileSegment}` : "";
  return `${LOG_PREFIX}${profileSuffix}-${formatLocalDate(date)}${LOG_SUFFIX}`;
}

/** Treat blank settings as omitted without changing explicit paths. */
export function readExplicitLogFile(file: unknown): string | undefined {
  return typeof file === "string" && file.length > 0 ? file : undefined;
}

/** Resolves the configured log file or today's rolling default log path. */
export async function resolveConfiguredLogFilePath(
  config?: OpenClawConfig | null,
): Promise<string> {
  return (
    readExplicitLogFile(config?.logging?.file) ??
    fileLogTransport.resolveTarget(
      fileLogTransport.prepareTarget(resolveDefaultRollingLogFileName(), true, true),
    )
  );
}

/** Returns whether a configured path had the legacy default rolling filename shape. */
export function isLegacyRollingLogFilePath(file: string): boolean {
  const base = path.basename(file);
  return (
    base === `${LOG_PREFIX}-YYYY-MM-DD${LOG_SUFFIX}` ||
    ROLLING_LOG_FILE_RE.exec(base)?.[1] === LOG_PREFIX
  );
}

/** Advances a rolling log path to the requested date while preserving its profile family. */
export function resolveRollingLogFilePathForDate(file: string, date: Date): string {
  const match = ROLLING_LOG_FILE_RE.exec(path.basename(file));
  if (!match) {
    return isLegacyRollingLogFilePath(file)
      ? path.join(path.dirname(file), `${LOG_PREFIX}-${formatLocalDate(date)}${LOG_SUFFIX}`)
      : file;
  }
  return path.join(path.dirname(file), `${match[1]}-${formatLocalDate(date)}${LOG_SUFFIX}`);
}

/** Returns whether two dated rolling paths belong to the same profile family. */
export function isSameRollingLogFileFamily(left: string, right: string): boolean {
  const leftMatch = ROLLING_LOG_FILE_RE.exec(path.basename(left));
  const rightMatch = ROLLING_LOG_FILE_RE.exec(path.basename(right));
  return Boolean(leftMatch && rightMatch && leftMatch[1] === rightMatch[1]);
}
