import { expect, it, vi } from "vitest";
import { fetchClawHubJson } from "../infra/clawhub-client.js";
import { searchInstallablePluginPackages } from "./catalog-search.js";

vi.mock(import("../infra/clawhub-client.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchClawHubJson: vi.fn(),
}));

it("keeps ClawHub's mixed-family ranking and the best copy of duplicate names", async () => {
  const results = [
    { score: 4, package: { name: "shared", family: "code-plugin" } },
    { score: 6, package: { name: "bundle", family: "bundle-plugin" } },
    { score: 9, package: { name: "shared", family: "bundle-plugin" } },
    { score: 12, package: { name: "code", family: "code-plugin" } },
  ];
  vi.mocked(fetchClawHubJson).mockResolvedValue({ results });
  const signal = new AbortController().signal;
  await expect(
    searchInstallablePluginPackages({ query: "calendar", limit: 3, signal }),
  ).resolves.toEqual(results.slice(1));
  expect(fetchClawHubJson).toHaveBeenCalledWith({
    path: "/api/v1/plugins/search",
    search: { q: "calendar", limit: "3" },
    signal,
  });
});

it("uses the default limit for invalid programmatic values", async () => {
  vi.mocked(fetchClawHubJson).mockResolvedValue({ results: [] });
  await searchInstallablePluginPackages({ query: "calendar", limit: Number.NaN });
  expect(fetchClawHubJson).toHaveBeenLastCalledWith(
    expect.objectContaining({ search: { q: "calendar", limit: "20" } }),
  );
});
