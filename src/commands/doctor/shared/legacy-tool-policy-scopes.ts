export const TOOL_POLICY_ROOTS = ["tools", "agents", "channels", "gateway"] as const;

export function isToolPolicyPath(path: readonly string[]): boolean {
  if (path.at(-1) === "tools" || path.includes("toolsBySender")) {
    return true;
  }
  const byProviderIndex = path.lastIndexOf("byProvider");
  return byProviderIndex >= 0 && path.slice(0, byProviderIndex).includes("tools");
}
