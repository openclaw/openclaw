// Plugin catalog search tests cover family queries, score merging, and bounded results.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  searchClawHubPackages: vi.fn(),
}));

vi.mock("../infra/clawhub-packages.js", () => ({
  searchClawHubPackages: mocks.searchClawHubPackages,
}));

const { searchInstallablePluginPackages } = await import("./catalog-search.js");

function searchResult(
  name: string,
  family: "code-plugin" | "bundle-plugin",
  score: number,
  overrides?: {
    channel?: "official" | "community" | "private";
    isOfficial?: boolean;
    featuredAt?: number;
  },
) {
  return {
    score,
    package: {
      name,
      displayName: name,
      family,
      channel: overrides?.channel ?? ("community" as const),
      isOfficial: overrides?.isOfficial ?? false,
      featuredAt: overrides?.featuredAt,
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

describe("plugin catalog search", () => {
  beforeEach(() => {
    mocks.searchClawHubPackages.mockReset();
  });

  it("queries both installable families and merges duplicate packages by best score", async () => {
    mocks.searchClawHubPackages
      .mockResolvedValueOnce([
        searchResult("shared", "code-plugin", 4),
        searchResult("code-only", "code-plugin", 8),
      ])
      .mockResolvedValueOnce([
        searchResult("shared", "bundle-plugin", 9),
        searchResult("bundle-only", "bundle-plugin", 6),
      ]);

    const request = { query: "calendar", limit: 2, signal: new AbortController().signal };
    const results = await searchInstallablePluginPackages(request);

    expect(mocks.searchClawHubPackages.mock.calls).toEqual(
      ["code-plugin", "bundle-plugin"].map((family) => [{ ...request, family }]),
    );
    expect(
      mocks.searchClawHubPackages.mock.calls.every(([params]) => params.signal === request.signal),
    ).toBe(true);
    expect(results.map((entry) => [entry.package.name, entry.score])).toEqual([
      ["shared", 9],
      ["code-only", 8],
    ]);
    expect(results[0]?.package.family).toBe("bundle-plugin");
  });

  it("uses the default limit for invalid programmatic values", async () => {
    mocks.searchClawHubPackages.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await searchInstallablePluginPackages({ query: "calendar", limit: Number.NaN });

    const normalized = { query: "calendar", limit: 20, signal: undefined };
    expect(mocks.searchClawHubPackages.mock.calls).toEqual(
      ["code-plugin", "bundle-plugin"].map((family) => [{ ...normalized, family }]),
    );
  });

  it("keeps ClawHub's first result stable when limit increases from 1 to 2", async () => {
    const official = searchResult("@openclaw/team-reports", "code-plugin", 20, {
      channel: "official",
      isOfficial: true,
    });
    const community = searchResult("discord-activity", "code-plugin", 510, {
      channel: "community",
      isOfficial: false,
    });

    mocks.searchClawHubPackages.mockResolvedValueOnce([official]).mockResolvedValueOnce([]);
    const limitOne = await searchInstallablePluginPackages({ query: "discord-activity", limit: 1 });

    mocks.searchClawHubPackages
      .mockResolvedValueOnce([official, community])
      .mockResolvedValueOnce([]);
    const limitTwo = await searchInstallablePluginPackages({ query: "discord-activity", limit: 2 });

    expect(limitOne.map((entry) => entry.package.name)).toEqual(["@openclaw/team-reports"]);
    expect(limitTwo.map((entry) => entry.package.name)).toEqual([
      "@openclaw/team-reports",
      "discord-activity",
    ]);
  });

  it("preserves official and featured priority across families ahead of higher-score community hits", async () => {
    const communityCode = searchResult("community-code", "code-plugin", 510);
    const featuredCode = searchResult("featured-code", "code-plugin", 30, { featuredAt: 1700000 });
    const officialBundle = searchResult("@openclaw/official-bundle", "bundle-plugin", 20, {
      channel: "official",
      isOfficial: true,
    });

    mocks.searchClawHubPackages
      .mockResolvedValueOnce([featuredCode, communityCode])
      .mockResolvedValueOnce([officialBundle]);

    const results = await searchInstallablePluginPackages({ query: "discord", limit: 3 });

    expect(results.map((entry) => entry.package.name)).toEqual([
      "@openclaw/official-bundle",
      "featured-code",
      "community-code",
    ]);
  });

  it("preserves ClawHub's within-family order even when a later result has a higher raw score", async () => {
    const first = searchResult("first-ranked", "code-plugin", 15);
    const second = searchResult("second-ranked", "code-plugin", 300);

    mocks.searchClawHubPackages.mockResolvedValueOnce([first, second]).mockResolvedValueOnce([]);

    const results = await searchInstallablePluginPackages({ query: "ranked", limit: 2 });

    expect(results.map((entry) => entry.package.name)).toEqual(["first-ranked", "second-ranked"]);
  });
});
