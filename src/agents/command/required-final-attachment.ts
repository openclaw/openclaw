import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NormalizedOutboundPayload } from "../../infra/outbound/payloads.js";

/**
 * Opt-in requirement for one session-final delivery: the final must be exactly one channel
 * message carrying this staged file with a nonempty caption the session wrote. Anything else is
 * refused before any external effect.
 */
export type RequiredFinalAttachment = {
  /** Absolute local path of the staged, already authorized file. */
  path: string;
  /** Expected lowercase hex SHA-256 of the file. */
  sha256: string;
};

const SHA256_HEX = /^[0-9a-f]{64}$/u;

function localMediaPath(ref: string): string | undefined {
  if (ref.startsWith("file://")) {
    try {
      return path.resolve(fileURLToPath(ref));
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(ref) ? path.resolve(ref) : undefined;
}

/** Validates the request shape; returns a reason when it cannot be honored. */
function invalidRequiredFinalAttachment(required: RequiredFinalAttachment): string | undefined {
  if (!path.isAbsolute(required.path)) {
    return "required attachment path must be absolute";
  }
  if (!SHA256_HEX.test(required.sha256)) {
    return "required attachment sha256 must be 64 lowercase hex characters";
  }
  return undefined;
}

/**
 * Checks the prepared final batch against the requirement. Returns undefined when the batch is
 * exactly one captioned message with the required file, otherwise the reason it would not be.
 *
 * `captionLimit` is the channel's text chunk limit: a longer caption would be split into a media
 * message plus trailing text messages, so it is refused instead.
 */
export async function checkRequiredFinalAttachment(params: {
  payloads: readonly NormalizedOutboundPayload[];
  required: RequiredFinalAttachment;
  captionLimit?: number;
  readFileImpl?: (filePath: string) => Promise<Buffer>;
}): Promise<string | undefined> {
  const invalid = invalidRequiredFinalAttachment(params.required);
  if (invalid) {
    return invalid;
  }
  if (params.payloads.length !== 1) {
    return `expected exactly one final payload, got ${params.payloads.length}`;
  }
  const [payload] = params.payloads;
  if (!payload) {
    return "expected exactly one final payload, got 0";
  }
  if (payload.mediaUrls.length !== 1) {
    return `expected exactly one attachment, got ${payload.mediaUrls.length}`;
  }
  const expectedPath = path.resolve(params.required.path);
  if (localMediaPath(payload.mediaUrls[0] ?? "") !== expectedPath) {
    return "final attachment is not the required file";
  }
  if (payload.audioAsVoice || payload.presentation || payload.interactive || payload.location) {
    return "final payload carries content other than one captioned attachment";
  }
  const caption = payload.text.trim();
  if (!caption) {
    return "final attachment has no caption";
  }
  if (params.captionLimit !== undefined && params.captionLimit > 0) {
    if (payload.text.length > params.captionLimit) {
      return `caption length ${payload.text.length} exceeds the channel limit ${params.captionLimit} and would be split`;
    }
  }
  let bytes: Buffer;
  try {
    bytes = await (params.readFileImpl ?? readFile)(expectedPath);
  } catch {
    return "required attachment is not readable";
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== params.required.sha256) {
    return "required attachment digest does not match";
  }
  return undefined;
}
