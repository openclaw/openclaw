import { expect, it, vi } from "vitest";
import { useLazyEnglishTest } from "./lazy-english.test-support.ts";

const loadI18n = useLazyEnglishTest();

it.each([
  { surface: "bundle preview", load: () => import("../components/file-preview-modal.tsx") },
  { surface: "file draft", load: () => import("../pages/chat/components/chat-file-drafts.ts") },
  { surface: "embedded panel", load: () => import("../pages/chat/chat-pane-embedded-panels.ts") },
])("loads file preview fallback copy with the $surface instead of startup", async ({ load }) => {
  const { manager } = await loadI18n();
  expect(manager.t("filePreview.label")).toBe("Support files");
  expect(manager.t("filePreview.listLabel")).toBe("filePreview.listLabel");
  expect(manager.t("chat.detailPanel.reloadBlocked")).toBe("chat.detailPanel.reloadBlocked");

  await manager.setLocale("de");
  // Cold module imports rerun registrations, but jsdom keeps its element registry.
  // This suite checks catalog loading without mounting those elements.
  const define = customElements.define.bind(customElements);
  const registration = vi
    .spyOn(customElements, "define")
    .mockImplementation((name, constructor, options) => {
      if (!customElements.get(name)) {
        define(name, constructor, options);
      }
    });
  try {
    await load();
  } finally {
    registration.mockRestore();
  }

  expect(manager.t("common.health")).toBe("Gesundheit");
  expect(manager.t("filePreview.label")).toBe("Support files");
  expect(manager.t("filePreview.listLabel")).toBe("Files");
  expect(manager.t("filePreview.fileCount", { count: "2" })).toBe("2 files");
  expect(manager.t("chat.detailPanel.reloadBlocked")).toBe(
    "This page can’t reload while you have unsaved file edits. Select Review file drafts.",
  );
  expect(manager.t("chat.detailPanel.copyContents")).toBe("Copy file contents");
});
