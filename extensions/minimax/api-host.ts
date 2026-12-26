export function isMinimaxCnHost(value: string | undefined): boolean {
  const trimmed = value?.trim();
  if (!trimmed || /^[\\/]/u.test(trimmed)) {
    return false;
  }
  const candidate = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const hostname = URL.parse(candidate)?.hostname.toLowerCase() ?? "";
  return (
    hostname === "api.minimax.cn" ||
    hostname === "minimaxi.com" ||
    hostname.endsWith(".minimaxi.com")
  );
}
