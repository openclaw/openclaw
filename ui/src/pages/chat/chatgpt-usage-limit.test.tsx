/* @vitest-environment jsdom */

import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { ChatGPTUsageLimit } from "./chatgpt-usage-limit.tsx";

let restoreDialog: () => void;
beforeEach(() => {
  restoreDialog = installDialogPolyfill();
});
afterEach(() => {
  cleanupSolid();
  restoreDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("copies the partner-guideline admin request only when clicked and offers a manual fallback", async () => {
  const firstWrite = Promise.withResolvers<void>();
  const retryWrite = Promise.withResolvers<void>();
  const writeText = vi
    .fn()
    .mockReturnValueOnce(firstWrite.promise)
    .mockReturnValueOnce(retryWrite.promise);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const view = mountSolid(() => <ChatGPTUsageLimit kind="business" open onClose={vi.fn()} />);
  flush();
  expect(writeText).not.toHaveBeenCalled();
  const copy = view.getByRole("button", { name: "Copy request for admin" });
  const request =
    "I’ve reached the limit for using my ChatGPT plan in OpenClaw. Could you increase our workspace’s usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";
  expect(view.queryByRole("link", { name: "Manage usage" })).toBeNull();
  copy.click();
  await vi.waitFor(() => expect(copy.hasAttribute("disabled")).toBe(true));
  firstWrite.resolve();
  await vi.waitFor(() =>
    expect(view.container.textContent).toContain(
      "Request copied. Send it to your workspace admin.",
    ),
  );
  expect(writeText).toHaveBeenCalledExactlyOnceWith(request);
  expect(copy.hasAttribute("disabled")).toBe(false);

  copy.click();
  await vi.waitFor(() => expect(copy.hasAttribute("disabled")).toBe(true));
  expect(view.container.textContent).not.toContain("Request copied.");
  retryWrite.reject(new Error("Clipboard denied"));
  await vi.waitFor(() =>
    expect(view.getByRole("alert").textContent).toContain("Couldn't copy the request."),
  );
  expect(view.container.textContent).not.toContain("Request copied.");
  expect(view.container.querySelector("blockquote")?.textContent).toBe(request);
  expect(copy.hasAttribute("disabled")).toBe(false);
});

it("directs consumers to ChatGPT usage settings without an admin request", () => {
  const view = mountSolid(() => <ChatGPTUsageLimit kind="consumer" open onClose={vi.fn()} />);
  flush();
  const link = view.getByRole("link", { name: "Manage usage" });
  expect(link.getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(view.getByRole("dialog").textContent).toContain("Review your usage settings in ChatGPT.");
  expect(view.queryByRole("button", { name: "Copy request for admin" })).toBeNull();
});

it("follows its owner's visibility and reports dismissal", () => {
  const [open, setOpen] = createSignal(false);
  const close = vi.fn(() => setOpen(false));
  const view = mountSolid(() => (
    <ChatGPTUsageLimit kind="business" open={open()} onClose={close} />
  ));
  flush();
  const dialog = view.container.querySelector("dialog")!;
  expect(dialog.open).toBe(false);
  setOpen(true);
  flush();
  expect(dialog.open).toBe(true);
  view.getByRole("button", { name: "Close" }).click();
  flush();
  expect(close).toHaveBeenCalledOnce();
  expect(dialog.open).toBe(false);
});
