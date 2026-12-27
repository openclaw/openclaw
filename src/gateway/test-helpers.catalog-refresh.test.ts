import { describe, expect, it } from "vitest";
import { withDefaultCatalogRefreshDisabled } from "./test-helpers.catalog-refresh.js";

describe("shared Gateway test catalog refresh default", () => {
  it("disables the refresh and keeps the other settings", () => {
    const config = { gateway: { port: 1 }, models: { mode: "merge", providers: {} } };
    expect(withDefaultCatalogRefreshDisabled(config)).toEqual({
      gateway: { port: 1 },
      models: { mode: "merge", providers: {}, catalogRefresh: { enabled: false } },
    });
    expect(config.models).not.toHaveProperty("catalogRefresh");
  });

  it.each([{ enabled: true }, { enabled: false }, { url: "http://127.0.0.1:1/catalog.json" }, {}])(
    "keeps an explicit setting: %j",
    (catalogRefresh) => {
      const config = { models: { catalogRefresh } };
      expect(withDefaultCatalogRefreshDisabled(config)).toBe(config);
    },
  );
});
