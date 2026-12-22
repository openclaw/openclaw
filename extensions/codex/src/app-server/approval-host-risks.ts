export function permissionHostRisks(value: string): string[] {
  const normalized = value.trim().toLowerCase();
  if (!normalized.includes("*")) {
    return [];
  }
  return isPrivateNetworkHostPattern(normalized)
    ? ["wildcard hosts", "private-network wildcards"]
    : ["wildcard hosts"];
}

function isPrivateNetworkHostPattern(value: string): boolean {
  const normalized = value.toLowerCase();
  const wildcardStripped = normalized.replace(/^\*\./, "");
  if (
    wildcardStripped === "localhost" ||
    ["local", "internal", "lan", "home", "corp", "private"].some(
      (suffix) => wildcardStripped === suffix || wildcardStripped.endsWith(`.${suffix}`),
    )
  ) {
    return true;
  }
  return (
    ["10.", "127.", "192.168.", "169.254."].some((prefix) => wildcardStripped.startsWith(prefix)) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(wildcardStripped)
  );
}
