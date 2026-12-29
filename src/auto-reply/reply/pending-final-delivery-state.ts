import { trimTextPreservingCode } from "../../shared/text/text-projection.js";
import { stripInternalMetadataForDisplay } from "./display-text-sanitize.js";

export function sanitizePendingFinalDeliveryText(text: string): string {
  return trimTextPreservingCode(stripInternalMetadataForDisplay(text));
}
