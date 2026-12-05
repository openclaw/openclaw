/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import {
  captureI18nStateForTesting,
  createI18nManagerForTesting,
} from "./lib/translate.test-support.ts";

vi.hoisted(() => vi.resetModules());

let restoreI18n: () => Promise<void>;

afterEach(() => restoreI18n());

it("loads bundle fallback copy with the file preview without replacing the active language", async () => {
  restoreI18n = captureI18nStateForTesting();
  const manager = createI18nManagerForTesting(async () => ({
    filePreview: { copyFile: "Datei kopieren" },
  }));
  expect(manager.t("filePreview.copyFile")).toBe("filePreview.copyFile");
  expect(manager.t("filePreview.label")).toBe("Support files");

  await manager.setLocale("de");
  await import("../pages/plugins/skill-preview.tsx");
  expect(manager.t("filePreview.searchPlaceholder")).toBe("filePreview.searchPlaceholder");
  await import("../components/file-preview-modal.tsx");

  expect(manager.t("filePreview.copyFile")).toBe("Datei kopieren");
  expect(manager.t("filePreview.searchPlaceholder")).toBe("Search files…");
  expect(manager.t("filePreview.label")).toBe("Support files");
  await manager.setLocale("en");
  expect(manager.t("filePreview.copyFile")).toBe("Copy file");
});
