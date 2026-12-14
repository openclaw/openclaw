import path from "node:path";
import type { SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND } from "../../shared/transcript-only-openclaw-assistant.js";

export type SessionTranscriptDeliveryMirror =
  | {
      kind: "channel-final";
      sourceMessageId?: string;
    }
  | {
      kind: "channel-final-suppressed";
      reason: "stale-foreground";
      sourceMessageId?: string;
    };

export type SubagentCompletionDirectDeliveryMirror = {
  kind: typeof SUBAGENT_COMPLETION_DIRECT_DELIVERY_KIND;
  workflow?: true;
};

function extractFileNameFromMediaUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const cleaned = trimmed.split(/[?#]/u, 1)[0] ?? trimmed;
  const parsed = URL.parse(cleaned);
  if (!parsed) {
    const base = path.basename(cleaned);
    return base && base !== "/" && base !== "." ? base : null;
  }
  const base = parsed.protocol === "data:" ? "" : path.basename(parsed.pathname);
  if (!base) {
    return null;
  }
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

export function resolveMirroredTranscriptText(params: {
  text?: string;
  mediaUrls?: string[];
}): string | null {
  const mediaUrls = params.mediaUrls?.filter((url) => url && url.trim()) ?? [];
  const trimmedText = params.text?.trim() ?? "";
  if (mediaUrls.length > 0) {
    const names = mediaUrls
      .map((url) => extractFileNameFromMediaUrl(url))
      .filter((name): name is string => Boolean(name && name.trim()));
    const mediaText = names.length > 0 ? names.join(", ") : "media";
    return trimmedText ? `${trimmedText}\n${mediaText}` : mediaText;
  }

  return trimmedText || null;
}
