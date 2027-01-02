export function formatApprovalDisplayPath(value: string): string {
  const normalized = value.trim();
  if (!normalized || /(^|[\\/])\.{1,2}(?=[\\/]|$)/.test(normalized)) {
    return normalized;
  }

  const homeMatch =
    normalized.match(/^\/(?:home|Users)\/([^/]+)(.*)$/) ??
    normalized.match(/^[A-Za-z]:[\\/]Users[\\/]([^\\/]+)(.*)$/i);
  const homeSegment = homeMatch?.[1];
  return homeMatch && homeSegment !== undefined && homeSegment !== "." && homeSegment !== ".."
    ? `~${(homeMatch[2] ?? "").replaceAll("\\", "/")}`
    : normalized;
}
