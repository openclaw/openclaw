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
  for (const slot of videoSlots) {
    if (Buffer.byteLength(body, "utf8") < GOOGLE_REQUEST_BYTES_EXCLUSIVE) {
      break;
    }
    if (slot === videoSlots.at(-1) && historicalAudio) {
      // The newest video matters more than replayed recordings.
      try {
        return fitGoogleAudioHistory(
          request,
          Buffer.byteLength(body, "utf8"),
          historicalAudio,
          originalContents,
        );
      } catch {
        // Replayed audio alone does not free enough room, so the video has to go as well.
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
