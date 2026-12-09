import { describe, expect, it } from "vitest";
import { useLazyEnglishTest } from "./lazy-english.test-support.ts";

const loadI18n = useLazyEnglishTest();

describe("Browser English loading", () => {
  it.each([
    { surface: "annotation", load: () => import("../components/browser/browser-annotation.ts") },
    {
      surface: "owner",
      load: () => import("../components/browser/browser-panel-owner.ts"),
    },
    { surface: "client", load: () => import("../components/browser/browser-client.ts") },
    { surface: "toolbar", load: () => import("../components/browser/browser-panel-render.tsx") },
  ])(
    "loads fallback copy from the standalone $surface without replacing siblings",
    async ({ load }) => {
      const { en, manager } = await loadI18n();
      const browser = en.browser;
      const errors = browser.errors;
      const annotatePrompt = browser.annotatePrompt;
      const title = browser.title;
      expect(browser.downloading).toBeUndefined();
      expect(browser.downloadFile).toBeUndefined();
      expect(browser.navigationBlocked).toBeUndefined();
      expect(errors.downloadFailed).toBeUndefined();
      expect(errors.downloadEmpty).toBeUndefined();
      expect(annotatePrompt.introUntitled).toBeUndefined();

      await manager.setLocale("de");
      await load();

      expect(en.browser).toBe(browser);
      expect(en.browser.errors).toBe(errors);
      expect(en.browser.annotatePrompt).toBe(annotatePrompt);
      expect(browser.title).toBe(title);
      expect(manager.t("browser.loading")).toBe("Loading page…");
      expect(errors.screenshotPathMissing).toBe(
        "Couldn’t capture the page. No screenshot path was returned. Try again.",
      );
      expect(manager.t("common.health")).toBe("Gesundheit");
      expect(manager.t("browser.downloading")).toBe("Downloading…");
      expect(manager.t("browser.downloadFile")).toBe("Download file");
      expect({
        blocked: manager.t("browser.navigationBlocked"),
        unverified: manager.t("browser.navigationCheckFailed"),
      }).toEqual({
        blocked:
          "Browser rules block this address. Select another tab or enter an allowed address.",
        unverified: "Couldn’t verify this tab’s address. Select Reload to try again.",
      });
      expect(manager.t("browser.errors.downloadEmpty")).toBe(
        "Couldn’t download this file. No file was returned. Try again.",
      );
      expect(
        manager.t("browser.annotatePrompt.introUntitled", { url: "https://example.com" }),
      ).toBe(
        "I annotated the page at https://example.com — the attached screenshot shows my markup.",
      );
      expect(manager.t("browser.errors.downloadFailed", { error: "HTTP 403" })).toBe(
        "Couldn’t download this file. Try again, or open it in your browser to save it.\nHTTP 403",
      );
    },
  );
});
