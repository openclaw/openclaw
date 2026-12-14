import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString as isNonEmptyMediaSource } from "@openclaw/normalization-core/string-coerce";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { resolveDeliveryQueueMediaDir } from "../../config/paths.js";

export const ARTIFACT_NAME_RE =
  /^(?:(?:g1|c1|r1)-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.[A-Za-z0-9]{1,10})?(?:\.part)?$/;

export function spoolRelativePath(
  absolutePath: string,
  stateDir: string | undefined,
): string | null {
  const spoolRoot = path.resolve(resolveDeliveryQueueMediaDir(stateDir));
  const candidate = path.resolve(absolutePath);
  const relative = path.relative(spoolRoot, candidate);
  return relative && !relative.includes(path.sep) && ARTIFACT_NAME_RE.test(relative)
    ? relative
    : null;
}

export function payloadMediaSources(payload: unknown): string[] {
  if (payload === null || payload === undefined) {
    throw new TypeError("Delivery media payload is missing");
  }
  const record = asNullableRecord(payload);
  if (!record) {
    return [];
  }
  const mediaUrls = record.mediaUrls ?? [];
  if (!Array.isArray(mediaUrls)) {
    throw new TypeError("Delivery media payload mediaUrls must be an array");
  }
  return [record.mediaUrl, ...mediaUrls].filter(isNonEmptyMediaSource);
}

/** Absolute spool paths a queue entry still needs in order to replay. */
export function collectEntrySpoolPaths(
  payloads: readonly ReplyPayload[],
  stateDir?: string,
): string[] {
  return payloads
    .flatMap(payloadMediaSources)
    .filter((source) => path.isAbsolute(source) && spoolRelativePath(source, stateDir))
    .map((source) => path.resolve(source));
}
