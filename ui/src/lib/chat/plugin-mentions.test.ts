import type { PluginCatalogEntry } from "@openclaw/gateway-protocol";
import { describe, expect, it } from "vitest";
import { isChatMentionablePlugin, rankPluginMentions } from "./plugin-mentions.ts";

function plugin(overrides: Partial<PluginCatalogEntry> & { id: string }): PluginCatalogEntry {
  return {
    name: overrides.id,
    installed: true,
    enabled: true,
    state: "enabled",
    category: "tool",
    ...overrides,
  };
}

describe("isChatMentionablePlugin", () => {
  it.each([
    ["a tool plugin", { category: "tool" }],
    ["a channel plugin", { category: "channel" }],
    [
      "a plugin with recommended prompts only",
      { category: "provider", recommendedPrompts: ["Hi"] },
    ],
    ["a media plugin", { category: "provider", capabilityCategories: ["media"] }],
    ["a plugin with a native UI only", { category: "memory", hasNativeUi: true }],
    ["a plugin with an active runtime", { runtime: { state: "active" as const } }],
  ] satisfies [string, Partial<PluginCatalogEntry>][])("includes %s", (_label, overrides) => {
    expect(isChatMentionablePlugin(plugin({ id: "p", ...overrides }))).toBe(true);
  });

  it.each([
    ["a provider-only plugin", { category: "provider" }],
    ["a memory plugin", { category: "memory" }],
    ["a context-engine plugin", { category: "context-engine" }],
    ["an uncategorized plugin", { category: undefined }],
    ["a disabled plugin", { enabled: false, state: "disabled" as const }],
    ["a plugin that needs setup", { state: "needs-setup" as const }],
    ["a plugin in error", { state: "error" as const }],
    ["a plugin that is not installed", { installed: false, state: "not-installed" as const }],
    ["a plugin whose service failed", { runtime: { state: "service-failed" as const } }],
    ["a plugin that is not loaded", { runtime: { state: "unloaded" as const } }],
    ["a plugin disabled at runtime", { runtime: { state: "disabled" as const } }],
  ] satisfies [string, Partial<PluginCatalogEntry>][])("excludes %s", (_label, overrides) => {
    expect(isChatMentionablePlugin(plugin({ id: "p", ...overrides }))).toBe(false);
  });
});

describe("rankPluginMentions", () => {
  const entries = [
    plugin({ id: "calendar-plus", name: "Calendar Plus" }),
    plugin({ id: "canvas", name: "Canvas" }),
    plugin({ id: "scan", name: "Document Scan" }),
    plugin({ id: "notes", name: "Camera Notes" }),
    plugin({ id: "provider-only", name: "Canvas Provider", category: "provider" }),
  ];
  const ids = (query: string, limit?: number) =>
    rankPluginMentions(entries, query, limit).map((entry) => entry.id);

  it("ranks id prefix, then name prefix, then substring", () => {
    expect(ids("ca")).toEqual(["calendar-plus", "canvas", "notes", "scan"]);
    expect(ids("scan")).toEqual(["scan"]);
    expect(ids("amera")).toEqual(["notes"]);
  });

  it("matches case-insensitively and trims the query", () => {
    expect(ids("  CANV ")).toEqual(["canvas"]);
  });

  it("returns every eligible plugin for an empty query, ordered by name", () => {
    expect(ids("")).toEqual(["calendar-plus", "notes", "canvas", "scan"]);
  });

  it("caps the result and breaks ties by name and then id", () => {
    expect(ids("", 2)).toEqual(["calendar-plus", "notes"]);
    expect(ids("", 0)).toEqual([]);
    const ties = [plugin({ id: "b", name: "Same" }), plugin({ id: "a", name: "Same" })];
    expect(rankPluginMentions(ties, "").map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("never offers an ineligible plugin", () => {
    expect(ids("provider")).toEqual([]);
  });
});
