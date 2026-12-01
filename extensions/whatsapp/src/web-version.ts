import type { WAVersion } from "baileys";
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from "./session.runtime.js";

const LIVE_VERSION_TIMEOUT_MS = 10_000;

type VersionLogger = { warn: (meta: Record<string, unknown>, message: string) => void };

// WhatsApp refuses outdated clients with status 405. Baileys pins its version in source, so a
// reachable pin can still be too old; keep the last revision WhatsApp itself served for outages.
let lastLiveVersion: WAVersion | undefined;

function newerVersion(left: WAVersion, right: WAVersion): WAVersion {
  for (const [index, value] of left.entries()) {
    const other = right[index] ?? 0;
    if (value !== other) {
      return value > other ? left : right;
    }
  }
  return left;
}

export async function resolveWhatsAppWebVersion(logger: VersionLogger): Promise<WAVersion> {
  let liveError: unknown;
  try {
    const live = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(LIVE_VERSION_TIMEOUT_MS),
    });
    if (live.isLatest) {
      lastLiveVersion = live.version;
      return live.version;
    }
    liveError = "error" in live ? live.error : undefined;
  } catch (error) {
    liveError = error;
  }
  const { version: pinned } = await fetchLatestBaileysVersion();
  const version = lastLiveVersion ? newerVersion(lastLiveVersion, pinned) : pinned;
  const reason =
    liveError && typeof liveError === "object" && "message" in liveError
      ? String(liveError.message)
      : String(liveError);
  logger.warn(
    { reason, version: version.join(".") },
    "could not read the live WhatsApp Web version; using a fallback that WhatsApp may reject with status 405",
  );
  return version;
}
