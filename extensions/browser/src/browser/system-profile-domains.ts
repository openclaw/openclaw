export function parseSystemProfileDomains(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("domains must be an array of domain strings");
  }
  const cleaned = raw
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (cleaned.length === 0) {
    throw new Error("domains must include at least one non-empty domain");
  }
  return cleaned;
}
