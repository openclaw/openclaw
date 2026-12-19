/** Search every Windows PATH source for PATHEXT launchers before trying bare npm shims. */
export function nodeHostLauncherSearchOrder(includeExtensionless?: boolean): readonly boolean[] {
  if (includeExtensionless !== undefined || process.platform !== "win32") {
    return [includeExtensionless ?? true];
  }
  return [false, true];
}
