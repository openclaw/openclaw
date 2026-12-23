/* @vitest-environment jsdom */

import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { PluginCatalogFilterMenu } from "./catalog-filter-menu.tsx";
import {
  pluginDiscoverySelectionFromSearch,
  type PluginDiscoverySelection,
} from "./discovery-selection.ts";

afterEach(cleanupSolid);

function mount(search: string, presentation: "immediate" | "deferred" = "immediate") {
  let current = pluginDiscoverySelectionFromSearch(search);
  const [selection, setSelection] = createSignal(current);
  const present = () => {
    setSelection(current);
    flush();
  };
  const onUpdate = vi.fn(
    (update: (selection: PluginDiscoverySelection) => PluginDiscoverySelection) => {
      current = update(current);
      if (presentation === "immediate") {
        present();
      }
    },
  );
  const view = mountSolid(() => (
    <PluginCatalogFilterMenu selection={selection()} onUpdate={onUpdate} />
  ));
  flush();
  const trigger = view.container.querySelector<HTMLButtonElement>(".plugin-filter-menu__trigger")!;
  const surface = () =>
    view.container.querySelector<HTMLElement>(`[id="${trigger.getAttribute("aria-controls")}"]`)!;
  const items = () =>
    [...surface().querySelectorAll<HTMLElement>('[role^="menuitem"]')].map((item) => ({
      label: item.getAttribute("aria-label"),
      checked: item.getAttribute("aria-checked"),
    }));
  const item = (label: string) =>
    surface().querySelector<HTMLElement>(`[role^="menuitem"][aria-label="${label}"]`)!;
  const open = () => {
    view.container.querySelector(".plugin-filter-menu")!.addEventListener(
      "overlay-show",
      () => {
        for (const row of surface().querySelectorAll<HTMLElement>('[role^="menuitem"]')) {
          row.scrollIntoView = vi.fn();
        }
      },
      { once: true },
    );
    trigger.click();
    flush();
  };
  const press = (target: Element, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const restore = (nextSearch: string) => {
    current = pluginDiscoverySelectionFromSearch(nextSearch);
    present();
  };
  return {
    trigger,
    surface,
    items,
    item,
    open,
    press,
    onUpdate,
    present,
    restore,
    current: () => current,
  };
}

it("names the trigger with the number of active filters", () => {
  const none = mount("");
  expect(none.trigger.getAttribute("aria-label")).toBe("Filter plugins");
  expect(none.trigger.querySelector(".plugin-filter-menu__count")).toBeNull();

  const linked = mount("?category=web&capabilities=web-fetch");
  expect(linked.trigger.getAttribute("aria-label")).toBe("Filter plugins, 1 active");
  expect(linked.trigger.querySelector(".plugin-filter-menu__count")?.textContent).toBe("1");

  const several = mount("?intent=official&capabilities=web-fetch,web-search");
  expect(several.trigger.getAttribute("aria-label")).toBe("Filter plugins, 3 active");
});

it("lists the selected capabilities first and toggles filters without closing", async () => {
  const menu = mount("?category=web&capabilities=web-search");
  menu.open();
  await waitForSolid(() => expect(menu.trigger.getAttribute("aria-expanded")).toBe("true"));
  expect(menu.items().slice(0, 2)).toEqual([
    { label: "Web search", checked: "true" },
    { label: "Text to speech", checked: "false" },
  ]);
  expect(menu.items().at(-2)).toEqual({ label: "Official only", checked: "false" });

  menu.item("Web fetching").click();
  expect(menu.current()).toEqual({
    intent: "all",
    category: "web",
    capabilities: "web-fetch,web-search",
  });
  menu.item("Official only").click();
  expect(menu.current()).toEqual({
    intent: "official",
    category: "web",
    capabilities: "web-fetch,web-search",
  });
  await waitForSolid(() => {
    expect(menu.item("Web fetching").getAttribute("aria-checked")).toBe("true");
    expect(menu.item("Official only").getAttribute("aria-checked")).toBe("true");
  });
  expect(menu.trigger.getAttribute("aria-expanded")).toBe("true");
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins, 3 active");
  expect(menu.items()[0]?.label).toBe("Web search");

  const clear = menu.item("Clear filters");
  clear.focus();
  menu.press(clear, "Enter");
  await waitForSolid(() =>
    expect(menu.current()).toEqual({ intent: "all", category: "web", capabilities: undefined }),
  );
  await waitForSolid(() => expect(clear.getAttribute("aria-disabled")).toBe("true"));
  expect(document.activeElement).toBe(clear);
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins");
  const updates = menu.onUpdate.mock.calls.length;
  clear.click();
  expect(menu.onUpdate).toHaveBeenCalledTimes(updates);
});

it("asks for each change against the page's selection, not the one it last rendered", async () => {
  const menu = mount("?category=web", "deferred");
  menu.open();
  await waitForSolid(() => expect(menu.trigger.getAttribute("aria-expanded")).toBe("true"));

  menu.item("Web fetching").click();
  menu.item("Web search").click();
  menu.item("Official only").click();
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins");
  expect(menu.current()).toEqual({
    intent: "official",
    category: "web",
    capabilities: "web-fetch,web-search",
  });

  menu.present();
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins, 3 active");
  expect(menu.item("Official only").getAttribute("aria-checked")).toBe("true");
});

it("moves from the capability search into the list and returns focus on Escape", async () => {
  const menu = mount("");
  menu.open();
  const search = () => menu.surface().querySelector<HTMLInputElement>("input[data-search]")!;
  await waitForSolid(() => expect(document.activeElement).toBe(search()));

  search().value = "web";
  search().dispatchEvent(new InputEvent("input", { bubbles: true }));
  await waitForSolid(() =>
    expect(menu.items().map(({ label }) => label)).toEqual([
      "Web search",
      "Web fetching",
      "Web content extraction",
      "Official only",
      "Clear filters",
    ]),
  );

  menu.press(search(), "ArrowDown");
  await waitForSolid(() => expect(document.activeElement).toBe(menu.item("Web search")));
  menu.press(menu.item("Web search"), "ArrowDown");
  await waitForSolid(() => expect(document.activeElement).toBe(menu.item("Web fetching")));
  menu.press(menu.item("Web fetching"), "Enter");
  await waitForSolid(() =>
    expect(menu.current()).toEqual({ intent: "all", category: null, capabilities: "web-fetch" }),
  );
  expect(menu.trigger.getAttribute("aria-expanded")).toBe("true");

  menu.press(document.activeElement!, "Escape");
  await waitForSolid(() => expect(menu.trigger.getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(menu.trigger);
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins, 1 active");
});

it("keeps focus on a deselected link-only capability until the menu closes", async () => {
  const menu = mount("?capabilities=storage");
  const reopenWithoutStorage = async () => {
    menu.open();
    await waitForSolid(() => {
      expect(menu.trigger.getAttribute("aria-expanded")).toBe("true");
      expect(menu.items()[0]?.label).toBe("Text to speech");
      expect(menu.items().some((item) => item.label === "storage")).toBe(false);
    });
  };
  expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins, 1 active");
  menu.open();
  await waitForSolid(() => expect(menu.items()[0]).toEqual({ label: "storage", checked: "true" }));
  const storage = menu.item("storage");
  storage.focus();
  menu.press(storage, "Enter");
  expect(menu.current()).toEqual({ intent: "all", category: null, capabilities: undefined });
  await waitForSolid(() => expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins"));
  expect(document.activeElement).toBe(storage);
  expect(storage.getAttribute("aria-checked")).toBe("false");
  menu.press(storage, "ArrowDown");
  await waitForSolid(() => expect(document.activeElement).toBe(menu.item("Text to speech")));
  menu.press(document.activeElement!, "Escape");
  await waitForSolid(() => expect(document.activeElement).toBe(menu.trigger));
  await reopenWithoutStorage();

  menu.restore("?capabilities=storage");
  await waitForSolid(() => expect(menu.item("storage")?.getAttribute("aria-checked")).toBe("true"));
  const restored = menu.item("storage");
  restored.focus();
  menu.press(restored, "Enter");
  await waitForSolid(() => expect(menu.trigger.getAttribute("aria-label")).toBe("Filter plugins"));
  expect(document.activeElement).toBe(restored);
  expect(restored.getAttribute("aria-checked")).toBe("false");
  menu.press(restored, "Escape");
  await waitForSolid(() => expect(document.activeElement).toBe(menu.trigger));
  await reopenWithoutStorage();
});
