import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function inferParamBFromIdOrName(text: string): number | null {
  const raw = normalizeLowercaseStringOrEmpty(text);
  const matches = raw.matchAll(
    /(?:^|[^a-z0-9])([a-z]?)(\d+(?:\.\d+)?)b(?:[-_\s]+(\d+)e)?(?=[^a-z0-9]|$)/g,
  );
  let best: number | null = null;
  for (const match of matches) {
    // Consume the entire active-size token so its fractional part cannot match again.
    if (match[1] === "a" || match[3]) {
      continue;
    }
    const numRaw = match[2];
    const value = Number(numRaw);
    if (!Number.isFinite(value) || value <= 0) {
      continue;
    }
    if (best === null || value > best) {
      best = value;
    }
  }
  return best;
}
