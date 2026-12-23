// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parsePluginCapabilities } from "../../../../packages/plugin-package-contract/src/capabilities.js";
import { PLUGIN_CAPABILITY_FAMILIES } from "./capability-families.tsx";
import {
  clearPluginDiscoveryFilters,
  pluginDiscoveryFilterCount,
  pluginDiscoverySearch,
  pluginDiscoverySelectionFromSearch,
  selectPluginDiscoveryShelf,
  togglePluginDiscoveryCapability,
  togglePluginDiscoveryOfficial,
  type PluginDiscoverySelection,
} from "./discovery-selection.ts";

const linked = pluginDiscoverySelectionFromSearch("?category=web&capabilities=web-fetch");

describe("plugin discovery filters", () => {
  it("opens the shared capability link with one active filter", () => {
    expect(linked).toEqual({ intent: "all", category: "web", capabilities: "web-fetch" });
    expect(pluginDiscoveryFilterCount(linked)).toBe(1);
  });

  it.each<[string, PluginDiscoverySelection, number]>([
    ["", { intent: "all", category: null, capabilities: undefined }, 0],
    ["?intent=official", { intent: "official", category: null, capabilities: undefined }, 1],
    [
      "?category=web&intent=official&capabilities=web-fetch%2Cweb-search",
      { intent: "official", category: "web", capabilities: "web-fetch,web-search" },
      3,
    ],
    ["?intent=trending", { intent: "trending", category: null, capabilities: undefined }, 0],
  ])("round-trips %j through the address", (search, selection, count) => {
    expect(pluginDiscoverySelectionFromSearch(search)).toEqual(selection);
    expect(pluginDiscoverySearch("", selection)).toBe(search);
    expect(pluginDiscoveryFilterCount(selection)).toBe(count);
  });

  it("ignores shelves and unknown capabilities that a category link cannot carry", () => {
    expect(
      pluginDiscoverySelectionFromSearch(
        "?category=web&intent=featured&capabilities=nope,web-fetch",
      ),
    ).toEqual(linked);
  });

  it("keeps unrelated parameters when filters change", () => {
    expect(
      pluginDiscoverySearch(
        "?view=compact&category=web&capabilities=web-fetch",
        clearPluginDiscoveryFilters(linked),
      ),
    ).toBe("?view=compact&category=web");
  });

  it("adds capabilities in vocabulary order and removes them without losing the category", () => {
    const both = togglePluginDiscoveryCapability(
      togglePluginDiscoveryCapability({ intent: "all", category: "web" }, "web-search"),
      "web-fetch",
    );
    expect(both).toEqual({ intent: "all", category: "web", capabilities: "web-fetch,web-search" });
    expect(togglePluginDiscoveryCapability(both, "web-search")).toEqual(linked);
    expect(togglePluginDiscoveryCapability(linked, "web-fetch")).toEqual({
      intent: "all",
      category: "web",
      capabilities: undefined,
    });
    expect(togglePluginDiscoveryCapability(linked, "not-a-capability")).toEqual(linked);
  });

  it("treats Official as a filter on All that a shelf replaces", () => {
    const official = togglePluginDiscoveryOfficial(linked);
    expect(official).toEqual({ intent: "official", category: "web", capabilities: "web-fetch" });
    expect(togglePluginDiscoveryOfficial(official)).toEqual(linked);
    expect(selectPluginDiscoveryShelf(official, { intent: "all", category: "voice" })).toEqual({
      intent: "official",
      category: "voice",
      capabilities: "web-fetch",
    });
    expect(selectPluginDiscoveryShelf(official, { intent: "all", category: null })).toEqual({
      intent: "official",
      category: null,
      capabilities: "web-fetch",
    });
    const trending = selectPluginDiscoveryShelf(official, { intent: "trending", category: null });
    expect(trending).toEqual({ intent: "trending", category: null, capabilities: "web-fetch" });
    expect(pluginDiscoveryFilterCount(trending)).toBe(1);
    expect(togglePluginDiscoveryOfficial(trending).intent).toBe("official");
  });

  it("clears every filter and keeps the shelf", () => {
    expect(
      clearPluginDiscoveryFilters({
        intent: "official",
        category: "web",
        capabilities: "web-fetch",
      }),
    ).toEqual({ intent: "all", category: "web", capabilities: undefined });
    expect(
      clearPluginDiscoveryFilters({
        intent: "featured",
        category: null,
        capabilities: "web-fetch",
      }),
    ).toEqual({ intent: "featured", category: null, capabilities: undefined });
  });

  it("offers only capabilities the link vocabulary accepts", () => {
    const slugs = PLUGIN_CAPABILITY_FAMILIES.map(({ slug }) => slug);
    expect(slugs).toContain("web-fetch");
    expect(slugs).toContain("web-search");
    expect(new Set(parsePluginCapabilities(slugs.join(",")))).toEqual(new Set(slugs));
    expect(slugs).toHaveLength(14);
  });
});
