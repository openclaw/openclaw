import { describe, expect, it } from "vitest";
import { composePackagePlugins } from "./package-plugin-composition.js";

describe("selected plugin package composition", () => {
  it("preserves npm's all-dependencies bundle form when selecting plugins", () => {
    const result = composePackagePlugins(
      {
        name: "openclaw",
        version: "2026.10.6",
        dependencies: { "core-dependency": "1.0.0" },
        bundledDependencies: true,
      },
      [
        {
          id: "fixture",
          packageJson: {
            name: "fixture-plugin",
            version: "2026.10.6",
            dependencies: { "plugin-dependency": "2.0.0" },
          },
        },
      ],
    );
    expect(result.bundleDependencies).toEqual(["core-dependency", "plugin-dependency"]);
    expect(result.bundledDependencies).toBeUndefined();
  });

  it("retains plugin-owned patched dependency bundles with the core bundle", () => {
    const result = composePackagePlugins(
      {
        name: "openclaw",
        version: "2026.10.6",
        dependencies: { "core-dependency": "1.12.0" },
        bundleDependencies: ["core-dependency"],
      },
      [
        {
          id: "media",
          packageJson: {
            name: "media-plugin",
            version: "2026.10.6",
            dependencies: { "@fixture/stream-codec": "0.6.1", transport: "1.0.0" },
            bundleDependencies: ["@fixture/stream-codec"],
          },
        },
        {
          id: "recorder",
          packageJson: {
            name: "recorder-plugin",
            version: "2026.10.6",
            dependencies: { "@fixture/recording": "0.1.31" },
            bundledDependencies: ["@fixture/recording"],
          },
        },
      ],
    );
    expect(result.bundleDependencies).toEqual([
      "@fixture/recording",
      "@fixture/stream-codec",
      "core-dependency",
    ]);
    expect(result.dependencies).toEqual({
      "core-dependency": "1.12.0",
      "@fixture/stream-codec": "0.6.1",
      transport: "1.0.0",
      "@fixture/recording": "0.1.31",
    });
  });
});
