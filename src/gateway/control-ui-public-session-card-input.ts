import { createHash } from "node:crypto";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { stripInternalMetadataForDisplay } from "../auto-reply/reply/display-text-sanitize.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { PUBLIC_SESSION_COPY } from "../shared/public-session-copy.js";

export function publicSessionEntryTitle(entry: SessionEntry) {
  return publicSessionTitle(entry.label?.trim() || entry.displayName?.trim() || "Shared session");
}

export function publicSessionTitle(title: string): string {
  return (
    truncateUtf16Safe(stripInternalMetadataForDisplay(title), 200).trim() ||
    PUBLIC_SESSION_COPY.sharedConversation
  );
}

export function publicSessionCardPublicationId(agentId: string, shareId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([agentId, shareId]))
    .digest("hex");
}
