import { createComponent, createSignal } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush } from "../test-helpers/solid-settle.ts";
import "../test-helpers/load-styles.ts";
import { AgentEmojiPicker } from "./agent-emoji-picker.tsx";

afterEach(() => document.body.replaceChildren());

it("selects an emoji above a modal and resets on reopen and remount", async () => {
  const dialog = document.createElement("dialog");
  const onSelect = vi.fn();
  document.body.append(dialog);
  dialog.showModal();
  const [disabled, setDisabled] = createSignal(false);
  const view = mountSolid(
    () =>
      createComponent(AgentEmojiPicker, {
        onSelect,
        get disabled() {
          return disabled();
        },
      }),
    { container: dialog },
  );
  flush();
  const picker = view.container.querySelector<HTMLElement>("openclaw-agent-emoji-picker")!;
  const trigger = picker.querySelector<HTMLButtonElement>(".agent-emoji-picker__trigger")!;
  const search = picker.querySelector<HTMLInputElement>(".emoji-search-panel__search")!;
  const popover = picker.querySelector<HTMLElement>(".agent-emoji-picker__popover")!;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await page.elementLocator(trigger).click();
  await expect.poll(() => popover.matches(":popover-open")).toBe(true);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement).toBe(search);
  await page.elementLocator(search).fill("rocket");
  const rocket = picker.querySelector<HTMLButtonElement>(".emoji-search-panel__choice")!;
  expect(rocket.textContent).toBe("🚀");
  expect(rocket.getAttribute("aria-label")).toBe("rocket");
  await page.elementLocator(rocket).click();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("🚀");
  await expect.poll(() => popover.matches(":popover-open")).toBe(false);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  await page.elementLocator(trigger).click();
  expect(search.value).toBe("");
  setDisabled(true);
  flush();
  await expect.poll(() => popover.matches(":popover-open")).toBe(false);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.disabled).toBe(true);
  dialog.close();
  view.unmount();
  const remounted = mountSolid(() => createComponent(AgentEmojiPicker, { onSelect }));
  flush();
  expect(remounted.container.querySelectorAll(".emoji-search-panel__choice")).toHaveLength(24);
});
