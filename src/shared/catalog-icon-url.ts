export function normalizeCatalogIconUrl(value: string): string | undefined {
  if (!value || value.length > 2_048) {
    return undefined;
  }
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.hostname && !url.username && !url.password && !url.hash
    ? url.href
    : undefined;
}
