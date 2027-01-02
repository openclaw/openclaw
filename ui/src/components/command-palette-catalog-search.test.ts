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

it("lists chats before plugins that are not installed yet", () => {
  const plugin = (label: string, installed: boolean): CommandPaletteItem => ({
    id: `plugin-${label}`,
    label,
    icon: "plug",
    category: "plugins",
    action: installed ? "nav:plugin-settings" : "nav:plugins",
  });
  const commands = filterCommandPaletteItems({
    query: "photo",
    includeSlashCommands: false,
    catalogItems: [plugin("Photo tools", true), plugin("PhotoRoom", false)],
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const items = mergeCommandPaletteItems(commands, [
    {
      id: "session-photo",
      label: "Photo backup check",
      icon: "messageSquare",
      category: "chats",
      action: "session:photo",
      session: { key: "photo", kind: "direct", updatedAt: 1 },
    },
  ]);
  const grouped = [...Map.groupBy(items, (item) => item.category)].flatMap(
    ([, entries]) => entries,
  );
  expect(grouped.map((item) => `${item.category}:${item.label}`)).toEqual([
    "plugins:Photo tools",
    "chats:Photo backup check",
    "more:PhotoRoom",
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

it("caches Unicode NFC normalization across interleaved catalogs and repeated keystrokes", () => {
  const primaryCatalog: CommandPaletteItem[] = Array.from({ length: 250 }, (_, index) => ({
    id: `item-${index}`,
    label: `Alpha ${index} command`,
    description: `Runs primary workflow ${index}`,
    searchText: `primary-alias-${index}`,
    primaryModel: "gpt-default",
    icon: "settings",
    category: "skills",
    action: `skill:primary:${index}`,
  }));
  const secondaryCatalog: CommandPaletteItem[] = Array.from({ length: 250 }, (_, index) => ({
    id: `item-${index}`,
    label: `Bravo ${index} command`,
    description: `Runs secondary workflow ${index}`,
    searchText: `secondary-alias-${index}`,
    primaryModel: "gpt-default",
    icon: "settings",
    category: "skills",
    action: `skill:secondary:${index}`,
  }));
  filterCommandPaletteItems({
    query: "a",
    includeSlashCommands: false,
    catalogItems: primaryCatalog,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  filterCommandPaletteItems({
    query: "b",
    includeSlashCommands: false,
    catalogItems: secondaryCatalog,
    desktopAvailable: false,
    custodianAvailable: false,
  });
  const normalizeSpy = vi.spyOn(String.prototype, "normalize");
  try {
    const first = filterCommandPaletteItems({
      query: "alpha 42",
      includeSlashCommands: false,
      catalogItems: primaryCatalog,
      desktopAvailable: false,
      custodianAvailable: false,
    });
    const second = filterCommandPaletteItems({
      query: "bravo 42",
      includeSlashCommands: false,
      catalogItems: secondaryCatalog,
      desktopAvailable: false,
      custodianAvailable: false,
    });
    const returned = filterCommandPaletteItems({
      query: "primary-alias-42",
      includeSlashCommands: false,
      catalogItems: primaryCatalog,
      desktopAvailable: false,
      custodianAvailable: false,
    });
    expect(first.named.map((item) => item.action)).toEqual(["skill:primary:42"]);
    expect(second.named.map((item) => item.action)).toEqual(["skill:secondary:42"]);
    expect(returned.more.map((item) => item.action)).toEqual(["skill:primary:42"]);
    expect(normalizeSpy.mock.calls.length).toBeLessThan(120);
  } finally {
    normalizeSpy.mockRestore();
  }
});
