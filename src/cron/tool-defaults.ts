export type CronToolDefaultsMode = "exact";

export function hasCronNativeAppSelector(tools: unknown, verifiedNames?: unknown): boolean {
  const selected =
    Array.isArray(verifiedNames) &&
    verifiedNames.length > 0 &&
    verifiedNames.every(
      (name) =>
        typeof name === "string" && name.startsWith("mcp__codex_apps__") && !name.includes("*"),
    )
      ? new Set(verifiedNames)
      : undefined;
  return (
    Array.isArray(tools) &&
    tools.some(
      (name) =>
        typeof name === "string" &&
        name.trim().toLowerCase().startsWith("mcp__codex_apps__") &&
        (!selected || selected.has(name.trim().toLowerCase())),
    )
  );
}

export function resolveCronToolDefaults(params: {
  toolsAllow: readonly string[] | null | undefined;
  defaultTools?: readonly string[];
  mode?: CronToolDefaultsMode;
}): readonly string[] | null | undefined {
  const { toolsAllow, defaultTools, mode } = params;
  if (mode === "exact" || !toolsAllow?.length || !defaultTools?.length) {
    return toolsAllow;
  }
  return [...new Set([...toolsAllow, ...defaultTools])];
}
