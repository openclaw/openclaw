/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import { cleanupSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createPage } from "./memory-panel.test-support.ts";
import { installMemoryWikiPanelViewTestTranslations } from "./view.test-helpers.ts";

const restoreTranslations = installMemoryWikiPanelViewTestTranslations();
afterAll(() => restoreTranslations());
afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const PREVIEW_TEXT = ".memory-wiki__preview-pre";
it("keeps the preview dialog and focused close control when its read fails, then opens a fresh page", async () => {
  const failure = deferred<unknown>();
  let fail = true;
  const page = await createPage({
    "wiki.get": () =>
      fail ? failure.promise : { title: "Fresh", path: "fresh.md", content: "Fresh wiki content" },
  });
  const pending = page.memoryWikiPanel.onOpenWikiPage("failed.md");
  flush();
  const dialog = page.query("openclaw-modal-dialog");
  expect(dialog).not.toBeNull();
  await waitForSolid(() => expect(dialog?.querySelector("dialog")?.dataset.phase).toBe("open"));
  const close = page.query<HTMLButtonElement>(".memory-wiki__preview-footer button")!;
  close.focus();
  expect(document.activeElement).toBe(close);
  failure.reject(new Error("Wiki request failed"));
  await pending;
  await page.waitText(".memory-wiki__error", "Wiki request failed");
  expect(page.query("openclaw-modal-dialog")).toBe(dialog);
  expect(page.query(".memory-wiki__preview-footer button")).toBe(close);
  expect(document.activeElement).toBe(close);
  close.click();
  flush();
  expect(page.query("openclaw-modal-dialog")).toBeNull();
  fail = false;
  await page.memoryWikiPanel.onOpenWikiPage("fresh.md");
  await page.waitText(PREVIEW_TEXT, "Fresh wiki content");
  expect(page.query(".memory-wiki__error")).toBeNull();
});
