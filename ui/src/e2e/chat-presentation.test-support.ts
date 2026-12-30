import type { Locator, Page } from "playwright";
import { expect } from "vitest";

export const exactButton = (root: Page | Locator, name: string | RegExp) =>
  root.getByRole("button", { name, exact: true });
export const polledText = (target: Locator) => expect.poll(() => target.textContent());
export const polledClipboard = (page: Page) =>
  expect.poll(() => page.evaluate(() => navigator.clipboard.readText()));
export const polledCount = (target: Locator) => expect.poll(() => target.count());
export const polledVisible = (target: Locator) => expect.poll(() => target.isVisible());
export const polledFocus = (target: Locator) =>
  expect.poll(() => target.evaluate((node) => node === document.activeElement));
export const polledAttribute = (target: Locator, name: string) =>
  expect.poll(() => target.getAttribute(name));
export const polledStyle = (target: Locator, name: keyof CSSStyleDeclaration) =>
  expect.poll(() => target.evaluate((node, key) => getComputedStyle(node)[key], name));
export async function expectTranscriptFailure(page: Page, text: string) {
  const match = page.getByText(text, { exact: true });
  const row = page
    .locator(".chat-thread .chat-run-failure-row, .chat-conversation-notices .chat-run-failure-row")
    .filter({ has: match });
  await row.getByText(text, { exact: true }).waitFor();
  expect(await row.count()).toBe(1);
  expect(
    await page.locator(".chat-footer .chat-error, .chat-footer .chat-run-failure-row").count(),
  ).toBe(0);
  return row;
}

export async function layoutBox(target: Locator) {
  const box = await target.boundingBox();
  expect(box, `Layout box for ${String(target)}`).not.toBeNull();
  if (!box) {
    throw new Error(`Missing layout box for ${String(target)}`);
  }
  return box;
}

type Box = Awaited<ReturnType<typeof layoutBox>>;
export const right = (box: Box) => box.x + box.width;
export const bottom = (box: Box) => box.y + box.height;

export async function selectTextAndReleasePointer(target: Locator) {
  await target.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await target.dispatchEvent("pointerup", { button: 0, pointerType: "mouse" });
}

export const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
