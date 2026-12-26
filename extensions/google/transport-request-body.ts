import {
  assertGoogleRequestSize,
  fitGoogleAudioHistory,
  GOOGLE_REQUEST_BYTES_EXCLUSIVE,
  GOOGLE_VIDEO_SLOT_OMISSION,
  replaceGooglePartWithText,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import type { GoogleGenerateContentRequest } from "./transport-stream-types.js";

export { assertGoogleRequestSize, replaceGooglePartWithText };

export function serializeGoogleRequest(
  request: GoogleGenerateContentRequest,
  videoSlots: Record<string, unknown>[],
  historicalAudio?: WeakSet<object>,
  originalContents?: GoogleGenerateContentRequest["contents"],
): string {
  let body = JSON.stringify(request);
  const partsOf = (turn: Record<string, unknown>) =>
    Array.isArray(turn.parts) ? (turn.parts as Record<string, unknown>[]) : [];
  // Tool results also use the user role, so look for the last message the user wrote.
  const currentParts =
    request.contents
      .filter((turn) => turn.role === "user")
      .map(partsOf)
      .findLast((parts) => parts.some((part) => !("functionResponse" in part))) ?? [];
  for (const slot of videoSlots) {
    if (Buffer.byteLength(body, "utf8") < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    if (currentParts.includes(slot) && historicalAudio) {
      // Videos in the current message matter more than replayed recordings.
      const parts = request.contents.flatMap(partsOf);
      const saved = parts.map((part) => ({ ...part }));
      try {
        return fitGoogleAudioHistory(
          request,
          Buffer.byteLength(body, "utf8"),
          historicalAudio,
          originalContents,
        );
      } catch {
        // Replayed audio alone does not free enough room: keep it and drop the video instead.
        parts.forEach((part, index) => {
          Reflect.deleteProperty(part, "text");
          Object.assign(part, saved[index]);
        });
      }
    }
    replaceGooglePartWithText(slot, GOOGLE_VIDEO_SLOT_OMISSION);
    body = JSON.stringify(request);
  }
  const bytes = Buffer.byteLength(body);
  if (bytes < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
    return body;
  }
  return fitGoogleAudioHistory(request, bytes, historicalAudio, originalContents);
}
