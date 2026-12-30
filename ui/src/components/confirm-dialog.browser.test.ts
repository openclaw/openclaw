import { createRoot, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { getRenderedModalDialog, nextFrame } from "../test-helpers/modal-dialog.ts";
import { flush, waitForSolid } from "../test-helpers/solid-settle.ts";
import { showConfirmChoiceDialog, showConfirmDialog } from "./confirm-dialog.ts";
import { showInputDialog } from "./input-dialog.tsx";
import "../styles.css";

let controller: AbortController;
let trigger: HTMLButtonElement;
async function setViewport(width: number, height: number) {
  await page.viewport(width, height);
  await expect.poll(() => window.innerWidth).toBe(width);
  await nextFrame();
}
beforeEach(async () => {
  await setViewport(1280, 720);
  controller = new AbortController();
  trigger = document.body.appendChild(document.createElement("button"));
  trigger.textContent = "Edit synthetic session";
  trigger.focus();
});
function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("openclaw-modal-dialog button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  )!;
}

afterEach(async () => {
  controller.abort();
  await Promise.resolve();
  document.body.replaceChildren();
});

describe("promise dialog native focus and dismissal", () => {
  it("keeps the acknowledgement above the actions after scrolling past a long title", async () => {
    await setViewport(160, 320);
    const result = showConfirmDialog({
      title: `Import ${"Example".repeat(13)}?`,
      message: "Review this template before importing it.",
      details: "Example template",
      requiredAcknowledgement: "I reviewed this template.",
      confirmLabel: "Import",
      signal: controller.signal,
    });
    const { dialog } = await getRenderedModalDialog(document.body);
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.scrollIntoView({ block: "center" });
    const actions = dialog.querySelector("openclaw-modal-actions")!;
    expect(checkbox.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      actions.getBoundingClientRect().top,
    );
    await userEvent.click(checkbox);
    await userEvent.click(button("Import"));
    await expect(result).resolves.toBe(true);
  });

  it("retains confirmation while live authority is unavailable", async () => {
    const live = createRoot((dispose) => {
      const [connected, setConnected] = createSignal(true);
      return { connected, setConnected, dispose };
    });
    try {
      const result = showConfirmDialog({
        compact: true,
        title: "Remove synthetic device?",
        message: "Its pairing stops working.",
        confirmLabel: "Remove",
        canConfirm: live.connected,
        signal: controller.signal,
      });
      const { dialog } = await getRenderedModalDialog(document.body);
      const submit = button("Remove");
      expect(submit.disabled).toBe(false);
      live.setConnected(false);
      flush();
      expect(submit.disabled).toBe(true);
      submit.click();
      expect(dialog.open).toBe(true);
      live.setConnected(true);
      flush();
      expect(submit.disabled).toBe(false);
      submit.click();
      await expect(result).resolves.toBe(true);
    } finally {
      live.dispose();
    }
  });

  it("aligns mobile choices, focuses Cancel, and restores the opener", async () => {
    await setViewport(390, 844);
    const result = showConfirmChoiceDialog({
      title: "Change this session?",
      message: "Your changes aren’t saved yet.",
      confirmLabel: "Save",
      alternativeLabel: "Discard",
      signal: controller.signal,
    });
    const { dialog } = await getRenderedModalDialog(document.body);
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(button("Cancel"));
    const top = button("Cancel").getBoundingClientRect().top;
    for (const label of ["Discard", "Save"]) {
      expect(Math.abs(button(label).getBoundingClientRect().top - top)).toBeLessThanOrEqual(1);
    }
    button("Discard").click();
    expect(document.activeElement).toBe(trigger);
    await expect(result).resolves.toBe("alternative");
  });

  it("keeps grouped mobile choices in visual DOM order without losing keyboard focus", async () => {
    await setViewport(390, 844);
    const secondary = "Archive only this session";
    const primary = "Archive all (3)";
    const result = showConfirmChoiceDialog({
      title: "Archive nested sessions?",
      message: "Synthetic nested-session scope",
      confirmLabel: primary,
      alternativeLabel: secondary,
      groupChoicesOnMobile: true,
      signal: controller.signal,
    });
    await getRenderedModalDialog(document.body);
    const order = () =>
      [...document.querySelectorAll("openclaw-modal-actions button")].map((control) =>
        control.textContent?.trim(),
      );
    await expect.poll(order).toEqual([secondary, primary, "Cancel"]);
    expect(document.activeElement).toBe(button("Cancel"));
    for (const name of ["close", secondary, primary, "Cancel"]) {
      if (
        navigator.platform.includes("Mac") &&
        navigator.userAgent.includes("AppleWebKit") &&
        !navigator.userAgent.includes("Chrome")
      ) {
        await userEvent.keyboard("{Alt>}{Tab}{/Alt}");
      } else {
        await userEvent.tab();
      }
      expect(document.activeElement).toBe(
        name === "close" ? document.querySelector(".oc-dialog__close") : button(name),
      );
    }
    for (const width of [1280, 390, 320, 390]) {
      await setViewport(width, 844);
      await expect
        .poll(order)
        .toEqual(width === 1280 ? ["Cancel", secondary, primary] : [secondary, primary, "Cancel"]);
      await expect.poll(() => document.activeElement).toBe(button("Cancel"));
    }
    button(primary).focus();
    for (const width of [1280, 390]) {
      await setViewport(width, 844);
      await expect
        .poll(order)
        .toEqual(width === 1280 ? ["Cancel", secondary, primary] : [secondary, primary, "Cancel"]);
      await expect.poll(() => document.activeElement).toBe(button(primary));
    }
    controller.abort();
    await expect(result).resolves.toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps pending input open during native cancellation", async () => {
    const pending = createDeferred<string | null>();
    const result = showInputDialog({
      title: "Rename session",
      defaultValue: "Synthetic session",
      signal: controller.signal,
      submit: () => pending.promise,
    });
    const { dialog, modal } = await getRenderedModalDialog(document.body);
    const input = modal.querySelector<HTMLInputElement>('input[name="value"]')!;
    expect(document.activeElement).toBe(input);
    button("Save").click();
    await waitForSolid(() => expect(input.disabled).toBe(true));
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(dialog.open).toBe(true);
    pending.resolve(null);
    await expect(result).resolves.toBe("Synthetic session");
    expect(document.activeElement).toBe(trigger);
  });
});

describe("shared dialog action row", () => {
  it.each([
    [390, 844, "Remove and delete checkout"],
    [390, 240, "Remove and delete checkout"],
    [320, 844, "Remove and delete checkout"],
    [320, 240, "Remove and delete checkout"],
    [1280, 720, "Remove and delete checkout"],
    [1280, 720, "Remove the project and delete its checkout from this computer"],
  ])("keeps buttons even, reachable and in Tab order at %d x %d", async (width, height, label) => {
    await setViewport(width, height);
    void showConfirmChoiceDialog({
      title: "Remove Synthetic project?",
      message:
        "People can no longer start sessions in this project. You can keep the cloned checkout on disk or delete it.",
      confirmLabel: "Remove",
      alternativeLabel: label,
      signal: controller.signal,
    });
    const { dialog } = await getRenderedModalDialog(document.body);
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
    const row = document.querySelector<HTMLElement>("openclaw-modal-actions")!;
    const buttons = ["Cancel", label, "Remove"].map(button);
    const box = (element: Element) => element.getBoundingClientRect();
    const style = getComputedStyle(row);
    const left = box(row.parentElement!).left + Number.parseFloat(style.paddingLeft);
    const right = box(row.parentElement!).right - Number.parseFloat(style.paddingRight);
    const lines = Map.groupBy(buttons, (action) => Math.round(box(action).top));
    const fits = width === 1280 && label === "Remove and delete checkout";
    expect(lines.size === 1).toBe(fits);
    if (fits) {
      const start = box(buttons[0]!).left;
      expect(start).toBeGreaterThan(left + 50);
      row.classList.add("modal-actions--wide");
      expect(box(row).left).toBeCloseTo(box(row.parentElement!).left, 0);
      expect(box(buttons[0]!).left).toBeCloseTo(start, 0);
      row.classList.remove("modal-actions--wide");
    }
    for (const line of lines.values()) {
      if (!fits) {
        expect(Math.abs(box(line[0]!).left - left)).toBeLessThanOrEqual(1);
      }
      expect(Math.abs(box(line.at(-1)!).right - right)).toBeLessThanOrEqual(1);
    }
    expect(box(document.querySelector(".oc-dialog__description")!).bottom).toBeLessThanOrEqual(
      box(buttons[0]!).top,
    );
    const body = document.querySelector<HTMLElement>(".oc-modal-dialog__body")!;
    body.scrollTop = body.scrollHeight;
    expect(box(buttons[2]!).bottom).toBeLessThanOrEqual(box(body).bottom + 1);
    document.querySelector<HTMLElement>(".oc-dialog__close")!.focus();
    const mac = navigator.platform.includes("Mac") && /Version\/.*Safari/.test(navigator.userAgent);
    for (const action of buttons) {
      await (mac ? userEvent.keyboard("{Alt>}{Tab}{/Alt}") : userEvent.tab());
      expect(document.activeElement).toBe(action);
    }
  });
});

describe("shared text-entry dialog composition", () => {
  it("keeps an IME composition-confirm Enter from submitting the form", async () => {
    const submit = vi.fn(async () => null);
    const result = showInputDialog({
      title: "Rename group",
      signal: controller.signal,
      submit,
    });
    const { modal } = await getRenderedModalDialog(document.body);
    const input = modal.querySelector<HTMLInputElement>('input[name="value"]')!;
    input.value = "に";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const confirmed = new CompositionEvent("compositionend", { bubbles: true });
    input.dispatchEvent(confirmed);
    const enterAfterConfirmation = (elapsedMs: number) => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "timeStamp", { value: confirmed.timeStamp + elapsedMs });
      input.dispatchEvent(event);
      return event;
    };

    expect(enterAfterConfirmation(1).defaultPrevented).toBe(true);
    expect(enterAfterConfirmation(99).defaultPrevented).toBe(true);
    expect(enterAfterConfirmation(100).defaultPrevented).toBe(false);
    expect(submit).not.toHaveBeenCalled();

    controller.abort();
    await expect(result).resolves.toBeNull();
  });
});
