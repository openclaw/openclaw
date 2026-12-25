import { cleanup, render } from "@solidjs/testing-library";
import { createSignal, flush, onCleanup, onSettled } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { item, mountMenu, trigger } from "../../test-helpers/solid-menu.tsx";
import { createOverlay } from "../overlay-lifecycle.ts";
import { useMenuMachine, type MenuBinding } from "./menu-machine.ts";

afterEach(cleanup);

it("looks up owned menu values without checking unrelated rows", () => {
  const { handle } = mountMenu();
  const archive = item("Archive");
  const assign = trigger("people-assign");
  using closest = vi.spyOn(archive, "closest");
  expect(handle.itemElement("assign")).toBe(assign);
  expect(handle.itemElement("ada")).toBeUndefined();
  expect(handle.itemElement("disabled")).toBeUndefined();
  expect(closest).not.toHaveBeenCalled();
});

it("resolves matching values in current group order, including focusable disabled rows", () => {
  const first = { kind: "group", id: "one", items: [{ id: "shared", label: "First" }] } as const;
  const second = {
    kind: "group",
    id: "two",
    items: [{ id: "shared", label: "Second", disabled: true, focusableWhenDisabled: true }],
  } as const;
  const [groups, setGroups] = createSignal([first, second]);
  const { handle } = mountMenu({
    get items() {
      return groups();
    },
  });
  expect(handle.itemElement("shared")).toBe(item("First"));
  setGroups([second, first]);
  flush();
  expect(handle.itemElement("shared")).toBe(item("Second"));
});

it("resolves the first registered highlight still owned by the menu", async () => {
  const overlay = createOverlay("menu-focus");
  let binding!: MenuBinding;
  const view = render(() => {
    onCleanup(() => overlay.dispose());
    binding = useMenuMachine(
      overlay,
      () => "ltr",
      () => {},
    );
    return (
      <div role="menu" popover="manual" ref={(node) => overlay.bindSurface(node)}>
        <button type="button" ref={binding.itemRef()} data-value="other">
          Other
        </button>
        <button type="button" ref={binding.itemRef()} data-value="active" id="original">
          Active
        </button>
        <button type="button" ref={binding.itemRef()} data-value="active" id="duplicate">
          Duplicate
        </button>
        <div role="menu" aria-label="Nested" />
      </div>
    );
  });
  flush();
  expect(overlay.request(true)).toBe(true);
  const active = view.getByText("Active");
  active.focus();
  await expect.poll(() => binding.highlightedValueNow()).toBe("active");
  expect(document.activeElement).toBe(active);

  const service = binding.runtime()!.service;
  const duplicate = view.getByText("Duplicate");
  const nested = view.getByRole("menu", { name: "Nested" });
  active.before(duplicate);
  using closest = vi.spyOn(view.getByText("Other"), "closest");
  expect(service.computed("highlightedId")).toBe(active.id);
  nested.append(active);
  expect(service.computed("highlightedId")).toBe(duplicate.id);
  expect(closest).not.toHaveBeenCalled();
});

it.each(["ltr", "rtl"] as const)("backs out of a cold submenu before Escape in %s", (dir) => {
  const { handle } = mountMenu({ dir });
  const press = (key: string) =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  expect(handle.open()).toBe(true);
  const assign = trigger("people-assign");
  assign.focus();
  press(dir === "ltr" ? "ArrowRight" : "ArrowLeft");
  expect(document.activeElement).toBe(item("Ada Rivera", "people-assign"));
  press(dir === "ltr" ? "ArrowLeft" : "ArrowRight");
  expect(document.activeElement).toBe(assign);
  expect(handle.overlay.open).toBe(true);
  press("Escape");
  expect(handle.overlay.open).toBe(false);
  expect(document.activeElement).toBe(trigger());
});

it("keeps current menu input reads bounded after visibility and direction changes", async () => {
  let binding!: MenuBinding;
  let surface!: HTMLDivElement;
  let contentReads = 0;
  const [direction, setDirection] = createSignal<"ltr" | "rtl">("ltr");
  const overlay = createOverlay("current-menu-inputs");
  render(() => {
    onCleanup(() => overlay.dispose());
    onSettled(() => overlay.bindSurface(surface));
    binding = useMenuMachine(overlay, direction, () => {}, undefined, {
      ids: {
        get content() {
          contentReads++;
          return "current-menu-inputs:content";
        },
      },
    });
    return (
      <div
        id="current-menu-inputs:content"
        popover="manual"
        ref={(element) => {
          surface = element;
        }}
      />
    );
  });
  flush();
  expect(binding.runtime()).toBeUndefined();
  expect(overlay.request(true)).toBe(true);
  await expect.poll(() => binding.runtime()).toBeDefined();
  expect(overlay.request(false)).toBe(true);
  await Promise.resolve();
  flush();
  const readCost = () => {
    contentReads = 0;
    const api = binding.runtime()!.read();
    expect(api.getContentProps().id).toBe("current-menu-inputs:content");
    return contentReads;
  };
  const initialCost = readCost();
  expect(initialCost).toBeGreaterThan(0);
  for (let index = 0; index < 16; index++) {
    setDirection(index % 2 === 0 ? "rtl" : "ltr");
    flush();
    expect(overlay.request(true)).toBe(true);
    await Promise.resolve();
    flush();
    expect(binding.runtime()!.read().open).toBe(true);
    expect(binding.runtime()!.service.prop("dir")).toBe(index % 2 === 0 ? "rtl" : "ltr");
    expect(overlay.request(false)).toBe(true);
    await Promise.resolve();
    flush();
    expect(binding.runtime()!.read().open).toBe(false);
  }
  expect(readCost()).toBe(initialCost);
});
