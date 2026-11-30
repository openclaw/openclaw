import { randomUUID } from "node:crypto";
import type { ElementHandle, Frame, JSHandle, Page } from "playwright-core";
import { resolveActInteractionTimeoutMs } from "./act-policy.js";

export type PanelSelectMenu = {
  id: string;
  options: { index: number; label: string; group: string; disabled: boolean; selected: boolean }[];
};

type SelectElement = HTMLSelectElement | HTMLIFrameElement | HTMLFrameElement;

const menus = new WeakMap<
  Page,
  {
    id: string;
    frame: Frame;
    element: ElementHandle<SelectElement>;
    options: JSHandle<{ option: HTMLOptionElement; label: string; value: string }[]>;
  }
>();

export function frameOwnsPanelSelect(page: Page, frame: Frame): boolean {
  return menus.get(page)?.frame === frame;
}

export async function isPanelSelectOpen(page: Page, id: string): Promise<boolean> {
  const menu = menus.get(page);
  if (!menu || menu.id !== id) {
    return false;
  }
  if (
    !menu.frame.isDetached() &&
    (await menu.element.evaluate((node) => node.matches(":open")).catch(() => false))
  ) {
    return menus.get(page) === menu;
  }
  if (menus.get(page) === menu) {
    menus.delete(page);
    await Promise.all([menu.element.dispose(), menu.options.dispose()]);
  }
  return false;
}

// The focused frame chain follows the actual click through transformed and cross-origin frames.
export async function readPanelSelect(page: Page): Promise<PanelSelectMenu | undefined> {
  for (let frame = page.mainFrame(); ;) {
    const handle: JSHandle<SelectElement | null> = await frame.evaluateHandle(() => {
      if (!navigator.platform.startsWith("Mac")) {
        return null;
      }
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
      }
      if (active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement) {
        return active;
      }
      // Authored base-select pickers already paint in the page. A closed or inline list
      // never needs a second picker, even if a click leaves focus on that select.
      return active instanceof HTMLSelectElement &&
        active.matches(":open") &&
        getComputedStyle(active, "::picker(select)").appearance !== "base-select"
        ? active
        : null;
    });
    const element: ElementHandle<SelectElement> | null = handle.asElement();
    if (!element) {
      await handle.dispose();
      return;
    }
    const child: Frame | null = await element.contentFrame();
    if (child) {
      frame = child;
      await element.dispose();
      continue;
    }
    const options = await element.evaluateHandle((node) =>
      node instanceof HTMLSelectElement
        ? Array.from(node.options, (option) => ({
            option,
            label: option.label,
            value: option.value,
          }))
        : [],
    );
    const choices = await options.evaluate((items) =>
      items.flatMap(({ option: item, label }, index) => {
        const group = item.parentElement instanceof HTMLOptGroupElement ? item.parentElement : null;
        if (
          item.hidden ||
          getComputedStyle(item).display === "none" ||
          (group && (group.hidden || getComputedStyle(group).display === "none"))
        ) {
          return [];
        }
        return [
          {
            index,
            label,
            group: group?.label ?? "",
            disabled: item.matches(":disabled"),
            selected: item.selected,
          },
        ];
      }),
    );
    const id = randomUUID();
    menus.set(page, { id, frame, element, options });
    return { id, options: choices };
  }
}

// An unaddressed dismissal consumes a click or Escape only while the native menu is open.
export async function finishPanelSelect(
  page: Page,
  id: string | null,
  index: number | null,
  signal?: AbortSignal,
): Promise<boolean> {
  const menu = menus.get(page);
  if (!menu || (id !== null && menu.id !== id)) {
    if (index !== null) {
      throw new Error("The dropdown changed. Open it again to choose an option.");
    }
    return false;
  }
  menus.delete(page);
  const closeNativePopup = async () => {
    // CDP Escape does not close the macOS popup. Blurring the control dismisses it;
    // restore focus only if the page did not move it during the blur event.
    return await menu.element
      .evaluate((select) => {
        if (select instanceof HTMLSelectElement && select.matches(":focus:open")) {
          select.blur();
          if (document.activeElement === document.body) {
            select.focus({ preventScroll: true });
          }
          return true;
        }
        return false;
      })
      .catch((error: unknown) => {
        // A navigation destroys the previous document and dismisses its popup.
        if (
          menu.frame.isDetached() ||
          page.isClosed() ||
          (error instanceof Error &&
            /execution context was destroyed|frame was detached|cannot find context with specified id/i.test(
              error.message,
            ))
        ) {
          return false;
        }
        throw error;
      });
  };
  try {
    // Preserve the option the user actually saw if the site reorders or replaces its options.
    if (index !== null) {
      try {
        const option = await menu.options.evaluateHandle(
          (rows, { optionIndex, select }) => {
            const row = rows[optionIndex];
            if (
              !row ||
              !select.matches(":open") ||
              row.option.closest("select") !== select ||
              row.option.matches(":disabled") ||
              row.option.label !== row.label ||
              row.option.value !== row.value
            ) {
              throw new Error("The dropdown changed. Open it again to choose an option.");
            }
            return row.option.selected ? null : row.option;
          },
          { optionIndex: index, select: menu.element },
        );
        try {
          const choice = option.asElement();
          if (choice) {
            await menu.element.selectOption(choice, {
              timeout: resolveActInteractionTimeoutMs(),
              signal,
            });
          }
        } finally {
          await option.dispose();
        }
      } catch (error) {
        // Preserve the choice error even if the page was replaced while dismissing it.
        await closeNativePopup().catch(() => {});
        throw error;
      }
    }
    return await closeNativePopup();
  } finally {
    await Promise.all([menu.element.dispose(), menu.options.dispose()]);
  }
}
