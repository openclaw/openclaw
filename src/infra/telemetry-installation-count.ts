import { createHash } from "node:crypto";

export const INSTALLATION_COUNT_HEADER = "OpenClaw-Installation-Count";
export const INSTALLATION_COUNT_USER_AGENT = "openclaw-installation-count/1";
const MAX_UTC_DAY = 99_999_999;

export function parseInstallationCountCapability(value: string | null): number | null {
  const match = /^1;(0|[1-9][0-9]{0,7})$/.exec(value ?? "");
  return match && match[0] === value ? Number(match[1]) : null;
}

export function installationCountStateKey(endpoint: string): string {
  return "telemetry.installationCount." + createHash("sha256").update(endpoint).digest("hex");
}

export function buildInstallationCountHeader(day: number, lastAttemptDay: unknown): string | null {
  if (!Number.isSafeInteger(day) || day < 0 || day > MAX_UTC_DAY) {
    return null;
  }
  if (lastAttemptDay === undefined) {
    return "1;" + day + ";31";
  }
  if (
    typeof lastAttemptDay !== "number" ||
    !Number.isSafeInteger(lastAttemptDay) ||
    lastAttemptDay < 0 ||
    lastAttemptDay >= day
  ) {
    return null;
  }
  return "1;" + day + ";" + Math.min(31, day - lastAttemptDay);
}
