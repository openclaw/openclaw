import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { REDACTED_FIELD_VALUE, type SensitiveSnapshotValues } from "./sensitive-field-values.js";

export type SnapshotUrlEntry = {
  masked?: boolean;
  text: string;
  ariaLabel?: string;
  url: string;
};

export function appendSnapshotUrls(
  snapshot: string,
  urls: readonly SnapshotUrlEntry[],
  sensitive: SensitiveSnapshotValues,
): string {
  if (urls.length === 0) {
    return snapshot;
  }
  const lines = urls.map(
    (entry, index) =>
      `${index + 1}. ${entry.masked ? REDACTED_FIELD_VALUE : sensitive.redactLinkText(entry.text, entry.ariaLabel) || entry.url} -> ${entry.url}`,
  );
  return `${snapshot}\n\nLinks:\n${lines.join("\n")}`;
}

// Both transports supply the captured DOM objects in the document's execution context.
export const SNAPSHOT_URL_SCRIPT = `(...maskedAnchors) => {
      const masked = new Set(maskedAnchors);
      const seen = new Set();
      const out = [];
      for (const anchor of document.querySelectorAll("a[href]")) {
        const href = anchor.href || "";
        if (!href || seen.has(href)) continue;
        const ariaLabel = anchor.getAttribute("aria-label")?.trim().slice(0, 121);
        const text = (anchor.innerText || anchor.textContent || ariaLabel || "")
          .replace(/\\s+/g, " ")
          .trim()
          .slice(0, 121) || href;
        seen.add(href);
        out.push({ text, url: href, ariaLabel, masked: masked.has(anchor) });
        if (out.length >= 100) break;
      }
      return out;
    }`;

export function parseSnapshotUrls(result: unknown): SnapshotUrlEntry[] {
  return Array.isArray(result)
    ? result.filter(
        (entry: unknown): entry is SnapshotUrlEntry =>
          isRecord(entry) &&
          typeof entry.text === "string" &&
          typeof entry.url === "string" &&
          (entry.masked === undefined || typeof entry.masked === "boolean") &&
          (entry.ariaLabel === undefined || typeof entry.ariaLabel === "string"),
      )
    : [];
}
