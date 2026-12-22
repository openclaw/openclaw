import { describe, expect, it } from "vitest";
import { resolvePluginWebSearchConfig } from "./plugin-web-search-config.js";

describe("resolvePluginWebSearchConfig", () => {
  it("ignores non-record plugin config values", () => {
    expect(
      resolvePluginWebSearchConfig(
        { plugins: { entries: { brave: { config: "nope" } } } },
        "brave",
      ),
    ).toBeUndefined();
  });
});
