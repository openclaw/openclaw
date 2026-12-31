/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDeferred as deferred } from "../../../../../test/helpers/promise.js";
import { createTestGatewayClient } from "../../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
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

it.each(["agent", "client", "access"])(
  "retires an open wiki preview on %s change and ignores its late response",
  async (change) => {
    const old = deferred<unknown>();
    const page = await createPage({ "wiki.get": () => old.promise });
    const read = page.memoryWikiPanel.onOpenWikiPage("old.md");
    flush();
    expect(page.query("openclaw-modal-dialog")).not.toBeNull();
    if (change === "agent") {
      page.setAgentId("other");
    } else if (change === "client") {
      page.context.emit({ client: createTestGatewayClient(async () => null) });
    } else {
      page.context.emit({ hello: gatewayHelloForMethods([], []) });
    }
    flush();
    expect(page.query("openclaw-modal-dialog")).toBeNull();
    old.resolve({ title: "Old", path: "old.md", content: "Previous scope" });
    await read;
    flush();
    expect(page.query("openclaw-modal-dialog")).toBeNull();
    expect(page.memoryWikiPanel.wikiPreview).toBeNull();
  },
);

it("reloads an open wiki preview on reconnect without publishing the earlier read", async () => {
  const old = deferred<unknown>();
  const fresh = deferred<unknown>();
  const get = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const page = await createPage({ "wiki.get": get });
  const read = page.memoryWikiPanel.onOpenWikiPage("page.md");
  const hello = page.context.gateway.snapshot.hello;
  page.context.emit({ phase: "reconnecting", hello: null });
  flush();
  page.context.emit({ phase: "connected", hello });
  await waitForSolid(() => expect(get).toHaveBeenCalledTimes(2));
  fresh.resolve({ title: "New", path: "page.md", content: "Updated" });
  await page.waitText(PREVIEW_TEXT, "Updated");
  old.resolve({ title: "Old", path: "page.md", content: "Previous" });
  await read;
  flush();
  expect(page.text(PREVIEW_TEXT)).toBe("Updated");
});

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
