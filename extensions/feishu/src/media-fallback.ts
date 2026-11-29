import path from "node:path";
import { statRegularFileSync } from "openclaw/plugin-sdk/security-runtime";
import {
  isBlockedHostnameOrIp,
  resolvePinnedHostnameWithPolicy,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { containsAsciiControlCharacter } from "openclaw/plugin-sdk/string-normalization-runtime";

const FEISHU_MEDIA_UPLOAD_FAILURE_FALLBACK_TEXT = "Media upload failed. Please try again.";

async function resolvePublicFeishuMediaReference(
  value: string | undefined,
): Promise<string | undefined> {
  const raw = value?.trim();
  if (!raw || containsAsciiControlCharacter(raw)) {
    return undefined;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    if (parsed.username || parsed.password || isBlockedHostnameOrIp(parsed.hostname)) {
      return undefined;
    }
    // A proxy route cannot prove its destination is public. Fail closed unless
    // local pinned DNS validates the URL without private or special-use answers.
    await resolvePinnedHostnameWithPolicy(parsed.hostname);
    return parsed.href;
  } catch {
    return undefined;
  }
}

export async function buildFeishuMediaFallbackText(params: {
  text?: string;
  mediaUrl?: string;
  mediaLinkStyle?: "attachment" | "plain";
}): Promise<string> {
  const mediaUrl = await resolvePublicFeishuMediaReference(params.mediaUrl);
  const attachmentText = mediaUrl
    ? `${params.mediaLinkStyle === "plain" ? "" : "📎 "}${mediaUrl}`
    : FEISHU_MEDIA_UPLOAD_FAILURE_FALLBACK_TEXT;
  return [params.text?.trim(), attachmentText].filter(Boolean).join("\n\n");
}

export function normalizePossibleLocalImagePath(text: string | undefined): string | null {
  const raw = text?.trim();
  if (!raw) {
    return null;
  }

  // Only auto-convert when the message is a pure path-like payload.
  // Avoid converting regular sentences that merely contain a path.
  const hasWhitespace = /\s/.test(raw);
  if (hasWhitespace) {
    return null;
  }

  // Ignore links/data URLs; those should stay in normal mediaUrl/text paths.
  if (/^(https?:\/\/|data:|file:\/\/)/i.test(raw)) {
    return null;
  }

  const ext = normalizeLowercaseStringOrEmpty(path.extname(raw));
  const isImageExt = [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".heic",
    ".tif",
    ".tiff",
  ].includes(ext);
  if (!isImageExt) {
    return null;
  }

  if (!path.isAbsolute(raw)) {
    return null;
  }
  try {
    const stat = statRegularFileSync(raw);
    if (stat.missing) {
      return null;
    }
  } catch {
    return null;
  }

  return raw;
}
