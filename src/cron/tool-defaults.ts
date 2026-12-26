export type CronToolDefaultsMode = "exact";

export function hasCronNativeAppSelector(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.some(
      (name) =>
        typeof name === "string" && name.trim().toLowerCase().startsWith("mcp__codex_apps__"),
    )
  );
}

export function resolveCronToolDefaults(params: {
  toolsAllow: readonly string[] | null | undefined;
  defaultTools?: readonly string[];
  mode?: CronToolDefaultsMode;
}): readonly string[] | null | undefined {
  const { toolsAllow, defaultTools, mode } = params;
  const selected =
    mode === "exact" || !toolsAllow?.length || !defaultTools?.length
      ? toolsAllow
      : [...new Set([...toolsAllow, ...defaultTools])];
  if (hasCronNativeAppSelector(selected) && selected?.some((tool) => tool.includes("*"))) {
    throw new Error(
      'Native app reads cannot be combined with wildcard tools. Set toolsAllowMode to "exact" and list only the required tools. No automation changes were saved.',
    );
  }
  return selected;
}
