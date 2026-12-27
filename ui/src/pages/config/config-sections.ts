const CONFIG_PAGES = [
  ["communications", ["messages", "tts", "transcripts"]],
  ["appearance", ["__appearance__", "ui"]],
  ["notifications", ["__notifications__"]],
  ["security", ["security", "approvals"]],
  ["automation", ["commands", "hooks", "bindings", "cron"]],
  ["mcp", ["mcp"]],
  ["memory", ["memory"]],
  ["talk", ["talk"]],
  ["infrastructure", ["gateway", "browser", "nodeHost", "discovery", "acp"]],
  ["updates", ["update"]],
  ["ai-agents", ["agents", "skills", "tools", "session"]],
  ["advanced", undefined],
] as const;

export type ConfigPageId = (typeof CONFIG_PAGES)[number][0];

export const MEMORY_SETTINGS_KEYS = ["citations", "search"] as const;
export const CONFIG_PAGE_IDS = CONFIG_PAGES.map(([pageId]) => pageId);
const CONFIG_SECTION_KEYS_BY_PAGE = Object.fromEntries<readonly string[] | undefined>(CONFIG_PAGES);

const CONFIG_PAGE_BY_SECTION = new Map<string, ConfigPageId | "plugin-settings">([
  ...CONFIG_PAGES.flatMap(([pageId, sectionKeys]) =>
    (sectionKeys ?? []).map((sectionKey) => [sectionKey, pageId] as const),
  ),
  ["plugins", "plugin-settings"],
]);

const SCOPED_CONFIG_SECTION_KEYS = new Set(CONFIG_PAGE_BY_SECTION.keys());
export const ADVANCED_EXCLUDED_SECTIONS: readonly string[] = [...SCOPED_CONFIG_SECTION_KEYS];

export function configSectionKeysForPage(pageId: ConfigPageId): readonly string[] | undefined {
  return CONFIG_SECTION_KEYS_BY_PAGE[pageId];
}

export function configPageForSection(sectionKey: string): ConfigPageId | "plugin-settings" {
  return CONFIG_PAGE_BY_SECTION.get(sectionKey) ?? "advanced";
}

export type ConfigSelection = { activeSection: string | null; activeSubsection: string | null };

export function defaultConfigSelection(pageId: ConfigPageId): ConfigSelection {
  const activeSection = configSectionKeysForPage(pageId)?.[0] ?? null;
  if (activeSection === null && pageId !== "advanced") {
    throw new Error("Unknown config page");
  }
  return { activeSection, activeSubsection: null };
}

export function normalizeConfigSelection(
  pageId: ConfigPageId,
  activeSection: string | null,
  activeSubsection: string | null,
): ConfigSelection {
  const sections = configSectionKeysForPage(pageId) ?? null;
  if (pageId === "advanced" && activeSection && SCOPED_CONFIG_SECTION_KEYS.has(activeSection)) {
    return { activeSection: null, activeSubsection: null };
  }
  if (sections && (!activeSection || !sections.includes(activeSection))) {
    return defaultConfigSelection(pageId);
  }
  return { activeSection, activeSubsection };
}

export function configSelectionFromSearch(pageId: ConfigPageId, search: string): ConfigSelection {
  const section = new URLSearchParams(search).get("section");
  if (!section) {
    return defaultConfigSelection(pageId);
  }
  return normalizeConfigSelection(pageId, section, null);
}
