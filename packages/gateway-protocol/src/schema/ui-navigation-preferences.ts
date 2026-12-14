export const UI_RAIL_SHORTCUTS_PREFERENCE_KEY = "ui.railShortcuts";
export const UI_PERSONAL_SESSION_GROUPS_PREFERENCE_KEY = "ui.personalSessionGroups";

export function parseSidebarSessionReference(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const prefix = value.startsWith("session:")
    ? "session:"
    : value.startsWith("session-rail:")
      ? "session-rail:"
      : null;
  return prefix ? value.slice(prefix.length).trim() || null : null;
}

export const DEFAULT_RAIL_SHORTCUTS = ["route:cron", "route:plugins", "route:usage"];

export function personalSessionPinKeys(entries: readonly unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    const key =
      typeof entry === "string" &&
      entry.startsWith("session:") &&
      parseSidebarSessionReference(entry);
    if (key) {
      keys.add(key);
    }
  }
  return keys;
}

export function setPersonalSessionPins(
  entries: readonly unknown[],
  keys: readonly string[],
  pinned: boolean,
): unknown[] {
  const existing = personalSessionPinKeys(entries);
  const wanted = new Set(keys);
  if (pinned) {
    return [
      ...entries,
      ...[...wanted].filter((key) => !existing.has(key)).map((key) => `session:${key}`),
    ];
  }
  return entries.filter(
    (entry) =>
      !(
        typeof entry === "string" &&
        entry.startsWith("session:") &&
        wanted.has(parseSidebarSessionReference(entry) ?? "")
      ),
  );
}
