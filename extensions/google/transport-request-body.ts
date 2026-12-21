import { GOOGLE_VIDEO_SLOT_OMISSION } from "openclaw/plugin-sdk/provider-transport-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GoogleGenerateContentRequest } from "./transport-stream-types.js";

const GOOGLE_REQUEST_BYTES_EXCLUSIVE = 20_000_000;

export function assertGoogleRequestSize(bytes: number): void {
  if (bytes >= GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    throw new Error(
      `Google request body must be smaller than ${GOOGLE_REQUEST_BYTES_EXCLUSIVE} bytes`,
    );
  }
}

export function replaceGooglePartWithText(part: Record<string, unknown>, text: string): void {
  Object.keys(part).forEach((key) => Reflect.deleteProperty(part, key));
  part.text = text;
}

export function serializeGoogleRequest(
  request: GoogleGenerateContentRequest,
  videoSlots: Record<string, unknown>[],
): string {
  let body = JSON.stringify(request);
  for (const slot of videoSlots.toReversed()) {
    if (Buffer.byteLength(body, "utf8") < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    replaceGooglePartWithText(slot, GOOGLE_VIDEO_SLOT_OMISSION);
    body = JSON.stringify(request);
  }
  const bytes = Buffer.byteLength(body);
  if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    return body;
  }
  return fitGoogleAudioHistory(request, bytes);
}

function fitGoogleAudioHistory(
  request: GoogleGenerateContentRequest,
  initialBytes: number,
): string {
  let bytes = initialBytes;
  const turns = Array.isArray(request.contents) ? request.contents : [];
  const completed = turns.findLastIndex(
    (turn) =>
      turn.role === "model" &&
      Array.isArray(turn.parts) &&
      !turn.parts.some((part) => isRecord(part) && part.functionCall),
  );
  const omission = "(audio omitted: recording history limit reached)";
  const replacementBytes = Buffer.byteLength(JSON.stringify({ text: omission }));
  for (const [index, turn] of turns.entries()) {
    if (turn.role !== "user" || !Array.isArray(turn.parts)) {
      continue;
    }
    for (const part of turn.parts) {
      if (
        !isRecord(part) ||
        !isRecord(part.inlineData) ||
        typeof part.inlineData.mimeType !== "string" ||
        !part.inlineData.mimeType.startsWith("audio/")
      ) {
        continue;
      }
      if (index >= completed) {
        throw new Error(
          "Google's request size limit includes encoded audio and chat history. Send fewer or shorter recordings, or start a new chat.",
        );
      }
      bytes -= Buffer.byteLength(JSON.stringify(part)) - replacementBytes;
      replaceGooglePartWithText(part, omission);
      if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
        break;
      }
    }
    if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
  }
  assertGoogleRequestSize(bytes);
  const body = JSON.stringify(request);
  assertGoogleRequestSize(Buffer.byteLength(body));
  return body;
}
