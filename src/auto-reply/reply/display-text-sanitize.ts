import { stripInternalRuntimeContext } from "../../agents/internal-runtime-context.js";
import { stripInboundMetadata } from "./strip-inbound-meta.js";

export function stripInternalMetadataForDisplay(text: string): string {
  return stripInboundMetadata(stripInternalRuntimeContext(text));
}
