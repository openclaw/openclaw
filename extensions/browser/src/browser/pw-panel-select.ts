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
    options: JSHandle<HTMLOptionElement[]>;
  }
>();

export function frameOwnsPanelSelect(page: Page, frame: Frame): boolean {
  return menus.get(page)?.frame === frame;
}

export async function isPanelSelectOpen(page: Page, id: string): Promise<boolean> {
  const menu = menus.get(page);
  return (
    menu?.id === id &&
    (await menu.element.evaluate((node) => node.matches(":open")).catch(() => false))
  );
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
      node instanceof HTMLSelectElement ? Array.from(node.options) : [],
    );
    const choices = await options.evaluate((items) =>
      items.flatMap((item, index) => {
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
            label: item.label,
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
          error instanceof Error &&
          /execution context was destroyed|frame was detached|cannot find context with specified id/i.test(
            error.message,
          )
        ) {
          return false;
        }
        throw error;
      });
  };
  try {
    // Preserve the option the user actually saw if the site reorders or replaces its options.
    if (index !== null) {
      const option = await menu.options.evaluateHandle((items, i) => items[i] ?? null, index);
      try {
        const choice = option.asElement();
        if (
          !choice ||
          !(await choice.evaluate(
            (item, select) =>
              select.matches(":open") &&
              item.closest("select") === select &&
              !item.matches(":disabled"),
            menu.element,
          ))
        ) {
          throw new Error("The dropdown changed. Open it again to choose an option.");
        }
        await menu.element.selectOption(choice, {
          timeout: resolveActInteractionTimeoutMs(),
          signal,
        });
      } catch (error) {
        // Preserve the choice error, including when the page disabled or removed the option.
        await closeNativePopup().catch(() => {});
        throw error;
      } finally {
        await option.dispose();
      }
    }
    return await closeNativePopup();
  } finally {
    await Promise.all([menu.element.dispose(), menu.options.dispose()]);
  }
}
