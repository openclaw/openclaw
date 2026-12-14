const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:(?![0-9])/i;

export function normalizeBrowserUrlDraft(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const hasExplicitScheme = EXPLICIT_SCHEME.test(trimmed);
  if (hasExplicitScheme && !/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  const candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`;
  const parsed = URL.parse(candidate);
  return parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")
    ? parsed.toString()
    : null;
}

export function resolveBrowserAddressInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const search = `https://www.google.com/search?${new URLSearchParams({ q: trimmed })}`;
  if (/^https?:\/\//i.test(trimmed)) {
    return normalizeBrowserUrlDraft(trimmed) ?? search;
  }
  if (EXPLICIT_SCHEME.test(trimmed)) {
    return /\s/.test(trimmed) ? search : null;
  }
  const host = trimmed.split(/[/?#]/, 1)[0] ?? "";
  if (!/\s/.test(host)) {
    const parsed = URL.parse(`https://${trimmed}`);
    if (
      parsed &&
      (parsed.hostname.includes(".") ||
        parsed.hostname === "localhost" ||
        parsed.hostname.startsWith("[") ||
        /:\d+$/.test(host))
    ) {
      return parsed.toString();
    }
  }
  return search;
}

export function bareNameAddress(raw: string): string | null {
  const host = raw.trim().split(/[/?#]/, 1)[0] ?? "";
  if (!/^[\p{L}\p{N}_-]+$/u.test(host)) {
    return null;
  }
  const url = normalizeBrowserUrlDraft(raw);
  return url && url !== resolveBrowserAddressInput(raw) ? url : null;
}

export function normalizeChromePageUrlDraft(raw: string): string | null {
  const parsed = URL.parse(raw.trim());
  return parsed?.protocol === "chrome:" && parsed.host ? parsed.href : null;
}
