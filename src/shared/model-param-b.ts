import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function inferParamBFromIdOrName(text: string): number | null {
  const raw = normalizeLowercaseStringOrEmpty(text);
  const matches = raw.matchAll(
    /(?:^|[^a-z0-9])[b-z]?(\d+(?:\.\d+)?)b(?:[-_\s]+(\d+)e)?(?=[^a-z0-9]|$)/g,
  );
  let best: number | null = null;
  for (const match of matches) {
    if (match[2]) {
      continue;
    }
    const numRaw = match[1];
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
