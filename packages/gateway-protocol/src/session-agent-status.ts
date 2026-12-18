import { isSelfContainedSvg } from "./svg-image.js";

export const SESSION_AGENT_ATTENTION_ICON_IDS = [
  "hand",
  "key",
  "alert",
  "flag",
  "lock",
  "hourglass",
] as const;

export type SessionAgentAttentionIconId = (typeof SESSION_AGENT_ATTENTION_ICON_IDS)[number];

export const SESSION_COLOR_IDS = [
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
] as const;

export type SessionColorId = (typeof SESSION_COLOR_IDS)[number];

export function normalizeSessionColorValue(value: string): SessionColorId | null {
  const normalized = value.trim().toLowerCase();
  return SESSION_COLOR_IDS.find((id) => id === normalized) ?? null;
}

export const SESSION_ICON_GLYPH_IDS = [
  "braces",
  "book",
  "monitor",
  "bot",
  "kanban",
  "coins",
] as const;

export type SessionIconGlyphId = (typeof SESSION_ICON_GLYPH_IDS)[number];

const SESSION_ICON_GLYPH_ID_SET = new Set<string>(SESSION_ICON_GLYPH_IDS);
export const SESSION_ICON_SVG_MAX_BYTES = 16 * 1024;
export const SESSION_ICON_SVG_DATA_URL_PREFIX = "data:image/svg+xml,";
const SVG_DATA_URL_RE = /^data:image\/svg\+xml(?:;charset=utf-8)?(;base64)?,/iu;

function normalizeSessionSvgIcon(value: string): string | null {
  if (value.length > SESSION_ICON_SVG_MAX_BYTES * 3 + 64) {
    return null;
  }
  const dataUrl = SVG_DATA_URL_RE.exec(value);
  let source = value;
  try {
    if (dataUrl) {
      const payload = value.slice(dataUrl[0].length);
      source = dataUrl[1]
        ? new TextDecoder("utf-8", { fatal: true }).decode(
            Uint8Array.from(atob(payload), (char) => char.charCodeAt(0)),
          )
        : decodeURIComponent(payload);
    }
    source = source.trim();
    if (
      new TextEncoder().encode(source).byteLength > SESSION_ICON_SVG_MAX_BYTES ||
      !isSelfContainedSvg(source)
    ) {
      return null;
    }
    return `${SESSION_ICON_SVG_DATA_URL_PREFIX}${encodeURIComponent(source)}`;
  } catch {
    return null;
  }
}
const sessionIconRe = new RegExp("^\\p{RGI_Emoji}$", "v");

export function normalizeSessionIconValue(value: string): string | null {
  const normalized = value.trim();
  if (!normalized) {
    return null;
  }
  if (SESSION_ICON_GLYPH_ID_SET.has(normalized)) {
    return normalized;
  }
  if (normalized.startsWith("<") || /^data:/iu.test(normalized)) {
    return normalizeSessionSvgIcon(normalized);
  }
  return sessionIconRe.test(normalized) ? normalized : null;
}

export type SessionAgentStatus = {
  note: string;
  expiresAt: number;
  attention?: SessionAgentAttentionIconId;
};
