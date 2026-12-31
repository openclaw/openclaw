import { expect, it, vi } from "vitest";
import {
  type CommandPaletteItem,
  filterCommandPaletteItems,
  getStaticCommandPaletteCatalogItems,
  mergeCommandPaletteItems,
} from "./command-palette-catalog-search.ts";

function expectItem(items: CommandPaletteItem[], expected: Partial<CommandPaletteItem>) {
  expect(items).toContainEqual(expect.objectContaining(expected));
}

it("opens meeting transcripts from search without querying agent chat history", () => {
  const commands = filterCommandPaletteItems({
    query: "meeting",
    includeSlashCommands: false,
    catalogItems: [],
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, []);
  expectItem(items, { label: "Meetings", action: "nav:meetings" });
});
it("exposes app cards and permission-filtered settings sections without RPCs", () => {
  const regular = getStaticCommandPaletteCatalogItems(false);
  const admin = getStaticCommandPaletteCatalogItems(true);

  expectItem(regular, { category: "apps", label: "iPhone" });
  expectItem(regular, { category: "settings", action: "nav:profile" });
  expect(regular.some((item) => item.action === "nav:security")).toBe(false);
  expect(admin.some((item) => item.action === "nav:security")).toBe(true);
  expect(regular.some((item) => item.label === "Meeting capture")).toBe(false);
  expectItem(admin, {
    label: "Meeting capture",
    action: "nav:communications",
    search: "?section=transcripts",
  });
});

it("lists named commands, sessions, archived sessions, loose matches, then message hits", () => {
  const session = (label: string, category: CommandPaletteItem["category"]) => ({
    id: `session-${label}`,
    label,
    icon: "messageSquare" as const,
    category,
    action: `session:${label}`,
    session: { key: label, kind: "direct" as const, updatedAt: 1 },
  });
  const setting = (label: string, description?: string): CommandPaletteItem => ({
    id: `settings-${label}`,
    label,
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
    description,
  });
  const commands = filterCommandPaletteItems({
    query: "voice",
    includeSlashCommands: false,
    catalogItems: [
      setting("Talk", "Wake word and voice replies"),
      setting("Talk voice"),
      setting("Voice"),
    ],
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, [
    session("Fix voice notes", "chats"),
    session("Voice", "chats"),
    session("Old voice notes", "archived"),
    session("message hit", "messages"),
  ]);
  expect(items.map((item) => `${item.category}:${item.label}`)).toEqual([
    "settings:Voice",
    "settings:Talk voice",
    "chats:Fix voice notes",
    "chats:Voice",
    "archived:Old voice notes",
    "more:Talk",
    "messages:message hit",
  ]);
});

it("keeps a named setting before the catalog cap excludes loose matches", () => {
  const catalogItems: CommandPaletteItem[] = Array.from({ length: 10 }, (_, index) => ({
    id: `loose-${index}`,
    label: `A setting ${index}`,
    description: "voice",
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
  }));
  catalogItems.push({
    id: "named",
    label: "Talk voice",
    icon: "settings",
    category: "settings",
    action: "nav:appearance",
  });
  const commands = filterCommandPaletteItems({
    query: "voice",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, []);
  expect(items[0]?.id).toBe("named");
  expect(items.filter((item) => catalogItems.some(({ id }) => id === item.id))).toHaveLength(10);
});

it("preserves exact rank and stable label order across >10 ties, NFC/NFD queries, and mutated items", () => {
  const catalogItems: CommandPaletteItem[] = [
    {
      id: "nfd-cafe",
      label: "Cafe\u0301 settings",
      icon: "settings",
      category: "settings",
      action: "nav:cafe",
    },
    ...Array.from({ length: 15 }, (_, index) => ({
      id: `sub-${index}`,
      label: `Run ${String(15 - index).padStart(2, "0")} alpha`,
      icon: "settings" as const,
      category: "settings" as const,
      action: `nav:sub-${index}`,
    })),
    {
      id: "tie-first",
      label: "Alpha",
      icon: "settings",
      category: "settings",
      action: "nav:tie-1",
    },
    {
      id: "tie-second",
      label: "Alpha",
      icon: "settings",
      category: "settings",
      action: "nav:tie-2",
    },
    {
      id: "prefix-a",
      label: "Alpha beta",
      icon: "settings",
      category: "settings",
      action: "nav:prefix-a",
    },
    {
      id: "model-hit",
      label: "Workspace",
      primaryModel: "alpha-pro",
      icon: "settings",
      category: "models",
      action: "nav:model",
    },
  ];
  const nfcResult = filterCommandPaletteItems({
    query: "caf\u00e9",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  expect(nfcResult.named.map((item) => item.id)).toEqual(["nfd-cafe"]);

  const alphaResult = filterCommandPaletteItems({
    query: "alpha",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
    primaryModelSearch: true,
  });
  expect(alphaResult.named.map((item) => item.id)).toEqual([
    "tie-first",
    "tie-second",
    "prefix-a",
    "sub-14",
    "sub-13",
    "sub-12",
    "sub-11",
    "sub-10",
    "sub-9",
    "sub-8",
  ]);
  expect(alphaResult.more).toEqual([]);

  // Mutating an item label invalidates its cached normalized search fields
  catalogItems[0]!.label = "Renamed target";
  const mutatedResult = filterCommandPaletteItems({
    query: "renamed",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  expect(mutatedResult.named.map((item) => item.id)).toEqual(["nfd-cafe"]);
});

it("caches Unicode NFC normalization across repeated keystrokes on large catalogs", () => {
  const catalogItems: CommandPaletteItem[] = Array.from({ length: 500 }, (_, index) => ({
    id: `item-${index}`,
    label: `Tool ${index} command`,
    description: `Runs workflow ${index}`,
    searchText: `alias-${index}`,
    primaryModel: "gpt-default",
    icon: "settings",
    category: "skills",
    action: `skill:${index}`,
  }));
  // Prime cache
  filterCommandPaletteItems({
    query: "t",
    includeSlashCommands: false,
    catalogItems,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const normalizeSpy = vi.spyOn(String.prototype, "normalize");
  try {
    for (const query of ["to", "too", "tool", "tool 42"]) {
      const result = filterCommandPaletteItems({
        query,
        includeSlashCommands: false,
        catalogItems,
        desktopAvailable: false,
        custodianAvailable: false,
      });
      expect(result.named.length).toBeGreaterThan(0);
    }
    // Only the 4 query strings + small static base item set should normalize, not 500 * 4 * 4 = 8,000 calls
    expect(normalizeSpy.mock.calls.length).toBeLessThan(120);
  } finally {
    normalizeSpy.mockRestore();
  }
});
