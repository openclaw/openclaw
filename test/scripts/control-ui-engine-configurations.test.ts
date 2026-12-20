import { describe, expect, it } from "vitest";
import { resolveEngineConfigurations } from "../../scripts/lib/control-ui-engine-configurations.ts";

describe("engine configuration selection", () => {
  it("keeps the default and separately named A/A control identical", () => {
    const [baseline, control] = resolveEngineConfigurations("default, control");
    expect(baseline).toEqual({
      name: "default",
      theme: "claw",
      themeMode: "light",
      locale: "en",
      deviceScaleFactor: 1,
      colorScheme: "light",
      reducedMotion: "no-preference",
      forcedColors: "none",
      accessibility: "default",
    });
    expect(control).toEqual({ ...baseline, name: "control" });
  });

  it.each([
    ["accessibility", "on"],
    ["accessibility-off", "off"],
  ])("resolves %s and its matching A/A control", (name, accessibility) => {
    const [baseline, configuration, control] = resolveEngineConfigurations(
      `default,${name},${name}-control`,
    );
    expect(configuration).toEqual({ ...baseline, name, accessibility });
    expect(control).toEqual({ ...configuration, name: `${name}-control` });
  });

  it("resolves each axis without changing unrelated defaults", () => {
    const [baseline] = resolveEngineConfigurations("default");
    const variants = resolveEngineConfigurations(
      "theme:crt:dark,theme:knot:light,locale:ja-JP,scale:3,reduced-motion,forced-colors",
    );
    expect(variants).toEqual([
      { ...baseline, name: "theme:crt:dark", theme: "crt", themeMode: "dark", colorScheme: "dark" },
      { ...baseline, name: "theme:knot:light", theme: "knot" },
      { ...baseline, name: "locale:ja-JP", locale: "ja-JP" },
      { ...baseline, name: "scale:3", deviceScaleFactor: 3 },
      { ...baseline, name: "reduced-motion", reducedMotion: "reduce" },
      { ...baseline, name: "forced-colors", forcedColors: "active" },
    ]);
  });
});
