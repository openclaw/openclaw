/* @vitest-environment jsdom */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureI18nStateForTesting,
  createI18nManagerForTesting,
} from "./lib/translate.test-support.ts";
import { en } from "./locales/en.ts";

vi.hoisted(() => vi.resetModules());
const startupUsage = structuredClone(en.usage);
let restoreI18n: () => Promise<void>;

beforeEach(() => {
  restoreI18n = captureI18nStateForTesting();
});

afterEach(async () => {
  en.usage = structuredClone(startupUsage);
  await restoreI18n();
});

afterAll(async () => {
  const { registerUsageEnglish } = await import("./locales/en-usage.ts");
  registerUsageEnglish();
});

describe("Usage English loading", () => {
  it.each([
    { surface: "export", load: () => import("../pages/usage/export.ts") },
    { surface: "Usage view", load: () => import("../pages/usage/view.tsx") },
  ])("loads fallback copy before $surface can use it", async ({ load }) => {
    const manager = createI18nManagerForTesting(async () => ({
      common: { health: "Gesundheit" },
      usage: { presets: { today: "Heute" } },
    }));
    const details = en.usage.details;
    expect(manager.t("usage.heatmap.title")).toBe("Token activity");
    expect(manager.t("usage.heatmap.cellTokens")).toBe("usage.heatmap.cellTokens");
    expect(manager.t("usage.breakdown.cacheRead")).toBe("Cache read");
    expect(manager.t("usage.details.collapse")).toBe("Collapse");
    expect(manager.t("usage.details.noUsageData")).toBe("usage.details.noUsageData");
    expect(manager.t("usage.scope.instance")).toBe("usage.scope.instance");
    expect(manager.t("usage.export.label")).toBe("usage.export.label");

    await manager.setLocale("de");
    await load();

    expect(manager.t("common.health")).toBe("Gesundheit");
    expect(manager.t("usage.presets.today")).toBe("Heute");
    expect(en.usage.details).toBe(details);
    expect(manager.t("usage.heatmap.title")).toBe("Token activity");
    expect(manager.t("usage.heatmap.cellTokens", { tokens: "100" })).toBe("100 tokens");
    expect(manager.t("usage.breakdown.cacheRead")).toBe("Cache read");
    expect(manager.t("usage.details.collapse")).toBe("Collapse");
    expect(manager.t("usage.details.noUsageData")).toBe("No usage data for this session.");
    expect(manager.t("usage.presets.last30d")).toBe("30d");
    expect(manager.t("usage.scope.instance")).toBe("Current instance");
    expect(manager.t("usage.scope.familyIncluded", { count: "2" })).toBe(
      "Historical lineage includes 2 session instances.",
    );
    expect(manager.t("usage.export.label")).toBe("Export");
    expect(manager.t("usage.export.changed")).toBe(
      "OpenClaw couldn’t confirm that the export matches the Usage report. Select Refresh, then export again.",
    );
  });
});
