import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { allMutationObserverOptions } from "../test-helpers/dom-probe.ts";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { Picker, type PickerParams, type PickerOption } from "./select-picker.ts";
import overlayStyles from "./solid/overlay.css?inline";
import "../styles/base.css";

document.documentElement.style.setProperty("--select-enter-duration", "0s");

const options: PickerOption[] = [
  { value: "fixture/anchor", label: "Anchor", description: "Fixture provider" },
  { value: "fixture/aurora-large", label: "Aurora Large" },
  { value: "other/aurora-small", label: "Aurora Small", disabled: true },
  ...Array.from({ length: 6 }, (_, index) => ({
    value: `fixture/model-${index}`,
    label: `Model ${index}`,
  })),
];

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
});

async function mount(
  overrides: Partial<PickerParams<PickerOption>> = {},
  containerTag: "div" | "label" = "div",
) {
  const params: PickerParams<PickerOption> = {
    label: "Model",
    value: "fixture/anchor",
    options,
    searchable: true,
    onChange: vi.fn(),
    ...overrides,
  };
  const container = document.createElement(containerTag);
  document.body.append(container);
  const mountTarget = document.createElement("div");
  container.append(mountTarget);
  let setParams!: (next: PickerParams<PickerOption>) => void;
  mountSolid(
    () => {
      const [current, setCurrent] = createSignal({ ...params });
      setParams = setCurrent;
      return Picker({
        get params() {
          return current();
        },
      });
    },
    { container: mountTarget },
  );
  const picker = container.querySelector("openclaw-select-picker")!;
  const next = document.createElement("button");
  next.id = "next";
  next.textContent = "Next";
  container.append(next);
  const update = async (patch: Partial<PickerParams<PickerOption>>) => {
    Object.assign(params, patch);
    setParams({ ...params });
    flush();
    await picker.updateComplete;
  };
  await picker.updateComplete;
  const trigger = picker.querySelector<HTMLButtonElement>("button")!;
  const open = async () => {
    trigger.click();
    await picker.updateComplete;
  };
  const search = async (value: string) => {
    const input = picker.querySelector<HTMLInputElement>("input")!;
    input.value = value;
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await picker.updateComplete;
    return input;
  };
  const rows = () => [...picker.querySelectorAll<HTMLElement>('[role="option"]:not([hidden])')];
  const key = async (name: string, input: KeyboardEventInit = {}) => {
    const target = picker.querySelector<HTMLElement>("[data-picker-focus]") ?? trigger;
    const event = new KeyboardEvent("keydown", {
      key: name,
      bubbles: true,
      cancelable: true,
      ...input,
    });
    target.dispatchEvent(event);
    await picker.updateComplete;
    return event;
  };
  return { params, picker, trigger, open, search, rows, key, update, container };
}

describe("Picker", () => {
  it("aligns flat choices on the icon column without indenting a text-only list", async () => {
    const p = await mount({ searchable: false, options: options.slice(0, 2) });
    await p.open();
    const labelStart = (row: HTMLElement) =>
      row.querySelector(".picker-select__label")!.getBoundingClientRect().left -
      row.getBoundingClientRect().left;
    const [first, second] = p.rows();
    const plain = labelStart(first!);
    await p.update({
      renderLeading: (option) => {
        if (option.value === options[0]!.value) {
          return undefined;
        }
        const icon = document.createElement("span");
        icon.style.width = "20px";
        return icon;
      },
    });
    expect(labelStart(second!)).toBeGreaterThan(plain);
    expect(labelStart(first!)).toBe(labelStart(second!));
    await p.update({ renderLeading: undefined });
    expect(p.rows().map(labelStart)).toEqual([plain, plain]);
  });

  it("consumes option clicks inside a native label without reactivating its trigger", async () => {
    const { page } = await import("vitest/browser");
    const p = await mount({ searchable: false, renderLeading: () => "●" }, "label");
    const labelText = document.createElement("span");
    labelText.textContent = "Model field";
    p.container.prepend(labelText);
    if (!(p.container instanceof HTMLLabelElement)) {
      throw new Error("Expected a native field label");
    }
    expect(p.container.control).toBe(p.trigger);
    const bubbled = vi.fn();
    p.container.addEventListener("click", bubbled);
    for (const part of [".picker-select__label", ".picker-select__leading"]) {
      await page.elementLocator(labelText).click();
      await expect.element(p.trigger).toHaveAttribute("aria-expanded", "true");
      const row = p.rows().find((option) => option.dataset.value === "fixture/aurora-large")!;
      await page.elementLocator(row.querySelector<HTMLElement>(part)!).click();
      await expect.element(p.trigger).toHaveAttribute("aria-expanded", "false");
    }
    expect(p.params.onChange).toHaveBeenCalledTimes(2);
    expect(p.params.onChange).toHaveBeenLastCalledWith("fixture/aurora-large");
    await page.elementLocator(p.trigger).click();
    await expect.element(p.trigger).toHaveAttribute("aria-expanded", "true");
    const disabled = p.rows().find((option) => option.getAttribute("aria-disabled") === "true")!;
    disabled.click();
    await p.picker.updateComplete;
    expect(p.trigger.getAttribute("aria-expanded")).toBe("true");
    expect(p.params.onChange).toHaveBeenCalledTimes(2);
    expect(
      bubbled.mock.calls.some(([event]) => event.target === disabled && event.defaultPrevented),
    ).toBe(true);
  });

  it("commits native keyboard selection once inside a label and retains trigger activation", async () => {
    const { userEvent } = await import("vitest/browser");
    const p = await mount({ searchable: false, options: options.slice(0, 3) }, "label");
    p.trigger.focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await expect.element(p.trigger).toHaveAttribute("aria-expanded", "false");
    expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("fixture/aurora-large");
    await userEvent.keyboard(" ");
    await expect.element(p.trigger).toHaveAttribute("aria-expanded", "true");
    expect(p.params.onChange).toHaveBeenCalledOnce();
  });

  it("opens long lists as a phone sheet and keeps short or opted-out lists anchored", async () => {
    const media = window.matchMedia("(max-width: 640px)");
    const long = Array.from({ length: 9 }, (_, index) => ({
      value: `model/${index}`,
      label: `Model ${index}`,
    }));
    const p = await mount({ searchable: false, options: long, value: "model/0" });
    const menu = p.picker.querySelector<HTMLElement>(".picker-select__menu")!;
    const opensAsSheet = async () => {
      await p.open();
      const sheet = menu.classList.contains("picker-select__menu--phone-sheet");
      await p.key("Escape");
      expect(menu.classList.contains("picker-select__menu--phone-sheet")).toBe(false);
      return sheet;
    };
    expect(await opensAsSheet()).toBe(media.matches);
    await p.update({ options: long.slice(0, 8), value: "model/0" });
    expect(await opensAsSheet()).toBe(false);
    await p.update({ options: long, value: "model/0", phoneSheet: false });
    expect(await opensAsSheet()).toBe(false);
    await p.update({ options: long.slice(0, 2), value: "model/0", phoneSheet: true });
    expect(await opensAsSheet()).toBe(media.matches);
  });

  it("keeps closed choices unmounted across catalog refreshes and shows current choices on open", async () => {
    const groupBy = vi.fn(() => undefined);
    const p = await mount({ searchable: false, groupBy });
    const menu = p.picker.querySelector<HTMLElement>(".picker-select__menu")!;
    expect(p.rows()).toHaveLength(0);
    expect(groupBy).not.toHaveBeenCalled();
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(menu, allMutationObserverOptions());
    try {
      await p.update({
        options: [{ value: "updated", label: "Updated choice" }],
        value: "updated",
      });
      mutations.push(...observer.takeRecords());
      expect(mutations).toHaveLength(0);
      expect(groupBy).not.toHaveBeenCalled();
      expect(p.trigger.getAttribute("aria-label")).toBe("Model: Updated choice");
      await p.key("ArrowDown");
      expect(p.rows().map((row) => row.textContent?.trim())).toEqual(["Updated choice"]);
      expect(document.activeElement).toBe(p.picker.querySelector(".picker-select__options"));
      await p.key("Escape");
      expect(p.rows()).toHaveLength(0);
      groupBy.mockClear();
      await p.update({ options, value: "fixture/anchor" });
      expect(p.rows()).toHaveLength(0);
      expect(groupBy).not.toHaveBeenCalled();
      await p.open();
      expect(p.rows()).toHaveLength(options.length);
      expect(p.params.onChange).not.toHaveBeenCalled();
    } finally {
      observer.disconnect();
    }
  });

  it("keeps grouped choices clickable near the viewport edge when overlay styles load later", async () => {
    const { page } = await import("vitest/browser");
    const initialViewport = { width: innerWidth, height: innerHeight };
    try {
      await page.viewport(1280, 1000);
      const lateOverlayStyles = document.createElement("style");
      lateOverlayStyles.textContent = overlayStyles;
      document.body.append(lateOverlayStyles);
      const p = await mount({
        value: "inherited",
        options: [
          { value: "inherited", label: "Use global default" },
          { value: "", label: "Disabled" },
          { value: "fixture/one", label: "One" },
          { value: "fixture/two", label: "Two" },
        ],
        groupBy: (option) =>
          option.value.startsWith("fixture/") ? { id: "fixture", label: "Fixture" } : undefined,
        searchable: "always",
      });
      p.container.style.cssText = "position:fixed;right:12px;top:calc(100vh - 50px);width:240px";
      await page.elementLocator(p.trigger).click();
      expect(
        p.picker
          .querySelector<HTMLElement>(".picker-select__menu")!
          .style.getPropertyValue("position-anchor"),
      ).toBe(p.trigger.style.getPropertyValue("anchor-name"));
      const row = p.picker.querySelector<HTMLElement>('[role="option"][data-value=""]')!;
      const menu = p.picker.querySelector<HTMLElement>(".picker-select__menu")!;
      const bounds = menu.getBoundingClientRect();
      const optionBounds = row.getBoundingClientRect();
      expect(optionBounds.top).toBeGreaterThanOrEqual(bounds.top);
      expect(optionBounds.bottom).toBeLessThanOrEqual(bounds.bottom);
      expect(bounds.bottom).toBeLessThanOrEqual(innerHeight);
      await page.elementLocator(row).click();
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("");
    } finally {
      await page.viewport(initialViewport.width, initialViewport.height);
    }
  });

  it("keeps reserved option values distinct from the popup, trigger, and list IDs", async () => {
    const p = await mount({
      value: "content",
      options: [
        { value: "content", label: "Content" },
        { value: "trigger", label: "Trigger" },
        { value: "list", label: "List" },
      ],
      searchable: "always",
    });
    await p.open();
    const search = p.picker.querySelector<HTMLInputElement>("input")!;
    for (const value of ["content", "trigger", "list"]) {
      const row = p.rows().find((option) => option.dataset.value === value)!;
      await expect.element(search).toHaveAttribute("aria-activedescendant", row.id);
      const active = document.getElementById(search.getAttribute("aria-activedescendant")!);
      expect(active?.getAttribute("role")).toBe("option");
      expect(active?.dataset.value).toBe(value);
      const ids = [...p.picker.querySelectorAll<HTMLElement>("[id]")].map((element) => element.id);
      expect(new Set(ids).size).toBe(ids.length);
      if (value !== "list") {
        await p.key("ArrowDown");
      }
    }
    await p.key("Enter");
    expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("list");
  });

  it.each([false, true])(
    "does not rewrite retained choices when search removes preceding rows (grouped=%s)",
    async (grouped) => {
      const choices = [
        { value: "other", label: "Other choice" },
        ...Array.from({ length: 8 }, (_, index) => ({
          value: "atlas-" + index,
          label: "Atlas " + index,
        })),
      ];
      const p = await mount({
        options: choices,
        value: "atlas-0",
        groupBy: grouped ? () => ({ id: "models", label: "Models" }) : undefined,
      });
      await p.open();
      await waitForSolid(() =>
        expect(p.picker.querySelector("[data-active]")?.getAttribute("data-value")).toBe("atlas-0"),
      );
      const retained = p.rows().find((row) => row.dataset.value === "atlas-3")!;
      const mutations: MutationRecord[] = [];
      const observer = new MutationObserver((records) => mutations.push(...records));
      if (!grouped) {
        observer.observe(p.picker.querySelector(".picker-select__options")!, { childList: true });
      }
      observer.observe(retained, allMutationObserverOptions());
      try {
        await p.search("atlas");
        mutations.push(...observer.takeRecords());
        expect(p.rows().map((row) => row.dataset.value)).toEqual(
          choices.slice(1).map((option) => option.value),
        );
        expect(mutations).toHaveLength(0);
        expect(retained.isConnected).toBe(true);
        const input = p.picker.querySelector("input")!;
        expect(
          document.getElementById(input.getAttribute("aria-activedescendant")!)?.dataset.value,
        ).toBe("atlas-0");
        expect(p.params.onChange).not.toHaveBeenCalled();
      } finally {
        observer.disconnect();
      }
    },
  );

  it("starts revealing a windowed selection before animation frames resume", async () => {
    await import("./select-picker-window.tsx");
    const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(0);
    try {
      const p = await mount({
        options: Array.from({ length: 1000 }, (_, index) => ({
          value: `model-${index}`,
          label: `Model ${index}`,
        })),
        value: "model-750",
        windowed: () => "",
      });
      p.container.style.width = "420px";
      await p.open();
      await waitForSolid(() =>
        expect(
          p.picker.querySelector<HTMLElement>(".picker-select__options")!.scrollTop,
        ).toBeGreaterThan(0),
      );
    } finally {
      cleanupSolid();
      frames.mockRestore();
    }
  });

  it("windows a caller-sized large catalog without truncating keyboard selection", async () => {
    const choices = Array.from({ length: 1000 }, (_, index) => ({
      value: `model-${index}`,
      label: index === 999 ? "Zebra last model" : `Model ${String(index).padStart(4, "0")}`,
      description:
        index === 750
          ? "A long description that wraps at the fixed picker width and must remain inside the viewport"
          : undefined,
      get disabled() {
        return index === 751;
      },
    }));
    const p = await mount({
      options: choices,
      value: "model-750",
      windowed: () => "",
    });
    p.container.style.width = "420px";
    using beyondTarget = vi.spyOn(choices[900]!, "disabled", "get");
    await p.open();
    const input = p.picker.querySelector<HTMLInputElement>("input")!;
    const viewport = p.picker.querySelector<HTMLElement>(".picker-select__options")!;
    const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
    const expectActive = async (value: string, position: number, count = 1000) => {
      await waitForSolid(() => {
        const row = active()!;
        expect(row?.dataset.value).toBe(value);
        expect(row.getAttribute("aria-posinset")).toBe(String(position));
        expect(row.getAttribute("aria-setsize")).toBe(String(count));
        const clip = viewport.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        expect(bounds.top).toBeGreaterThanOrEqual(clip.top - 1);
        expect(bounds.bottom).toBeLessThanOrEqual(clip.bottom + 1);
        expect(p.rows().length).toBeLessThan(50);
      });
    };
    await expectActive("model-750", 751);
    expect(viewport.scrollTop).toBeGreaterThan(0);
    await p.key("ArrowDown");
    await expectActive("model-752", 753);
    await p.update({ options: choices.with(0, { ...choices[0]!, label: "Updated" }) });
    await expectActive("model-752", 753);
    await p.key("ArrowUp");
    await expectActive("model-750", 751);
    expect(beyondTarget).not.toHaveBeenCalled();
    await p.key("ArrowDown");
    await expectActive("model-752", 753);
    await p.update({ options: choices.with(752, { ...choices[752]!, disabled: true }) });
    await expectActive("model-750", 751);
    expect((await p.key("Home")).defaultPrevented).toBe(false);
    const listKey = async (key: string) => {
      viewport.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
      flush();
    };
    using offscreen = vi.spyOn(choices[500]!, "disabled", "get");
    await listKey("End");
    await expectActive("model-999", 1000);
    await listKey("Home");
    await expectActive("model-0", 1);
    expect(offscreen).not.toHaveBeenCalled();
    viewport.focus();
    await listKey("z");
    expect(document.activeElement).toBe(input);
    await expectActive("model-0", 1);
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.update({
      options: [
        { value: "first", label: "First", disabled: true },
        ...choices,
        { value: "last", label: "Last", disabled: true },
      ],
    });
    await listKey("End");
    await expectActive("model-999", 1001, 1002);
    await listKey("Home");
    await expectActive("model-0", 2, 1002);
    await p.key("ArrowUp");
    await expectActive("model-999", 1001, 1002);
    await p.key("ArrowDown");
    await expectActive("model-0", 2, 1002);
    await p.search("Model 0998");
    await expectActive("model-998", 1, 1);
    expect(p.rows()).toHaveLength(1);
    await p.key("Enter");
    await waitForSolid(() =>
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("model-998"),
    );
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves closed-trigger Escape to the page after dismissing the menu without a write", async () => {
    const p = await mount();
    const pageKey = vi.fn();
    p.container.addEventListener("keydown", pageKey);
    p.trigger.focus();
    p.trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(pageKey).toHaveBeenCalledOnce();
    pageKey.mockClear();
    await p.open();
    await p.key("Escape");
    expect(pageKey).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(p.trigger);
    p.trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(pageKey).toHaveBeenCalledOnce();
    expect(p.params.onChange).not.toHaveBeenCalled();
  });

  it("names the field and current selection when the closed trigger receives focus", async () => {
    const p = await mount();
    p.trigger.focus();
    expect(p.trigger.getAttribute("aria-label")).toBe("Model: Anchor");
    await p.update({ value: "fixture/aurora-large" });
    expect(p.trigger.getAttribute("aria-label")).toBe("Model: Aurora Large");
    expect(p.params.onChange).not.toHaveBeenCalled();
  });

  it("retains the current short-menu choice when typeahead has no match", async () => {
    const p = await mount({
      options: [
        { value: "alpha", label: "Alpha" },
        { value: "beta", label: "Beta" },
      ],
      value: "beta",
    });
    await p.open();
    await p.key("z");
    await p.key("Enter");
    await waitForSolid(() => expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("beta"));
  });

  it.each([
    { value: "beta", disabled: false, expected: "beta" },
    { value: "", disabled: false, expected: "" },
    { value: "beta", disabled: true, expected: "gamma" },
    { value: null, disabled: false, expected: "gamma" },
  ])(
    "opens with ArrowUp at the enabled selection or last fallback (value=$value, disabled=$disabled)",
    async ({ value, disabled, expected }) => {
      const { userEvent } = await import("vitest/browser");
      const p = await mount({
        value,
        options: [
          { value: "", label: "Automatic" },
          { value: "alpha", label: "Alpha" },
          { value: "beta", label: "Beta", disabled },
          { value: "gamma", label: "Gamma" },
        ],
      });
      p.trigger.focus();
      await userEvent.keyboard("{ArrowUp}");
      await expect.element(p.trigger).toHaveAttribute("aria-expanded", "true");
      expect(p.params.onChange).not.toHaveBeenCalled();
      await userEvent.keyboard("{Enter}");
      await expect.element(p.trigger).toHaveAttribute("aria-expanded", "false");
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it("opens a compact menu with a printable key without committing it", async () => {
    const p = await mount({
      options: [
        { value: "alpha", label: "Alpha" },
        { value: "beta", label: "Beta" },
      ],
      value: "beta",
    });
    await p.key("a");
    expect(p.trigger.getAttribute("aria-expanded")).toBe("true");
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.key("Enter");
    await waitForSolid(() => expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("alpha"));
  });

  it("uses spaces and backspace for compact-menu typeahead without an early commit", async () => {
    const p = await mount({
      options: [
        { value: "cat", label: "Big Cat" },
        { value: "dog", label: "Big Dog" },
      ],
      value: "cat",
    });
    await p.open();
    for (const key of ["b", "i", "g", " ", "c", "Backspace", "d"]) {
      await p.key(key);
    }
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.key("Enter");
    await waitForSolid(() => expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("dog"));
  });

  it("filters label and exact reference substrings without changing the selected value", async () => {
    const p = await mount();
    await p.open();
    const filteredOut = p.rows()[0]!;
    await p.search("AURORA");
    filteredOut.click();
    expect(p.rows().map((row) => row.dataset.value)).toEqual([
      "fixture/aurora-large",
      "other/aurora-small",
    ]);
    await p.search("TURE/AURORA-L");
    expect(p.rows().map((row) => row.dataset.value)).toEqual(["fixture/aurora-large"]);
    expect(p.trigger.textContent).toContain("Anchor");
    expect(p.params.onChange).not.toHaveBeenCalled();
    p.picker.querySelector<HTMLInputElement>("input")!.focus();
    await p.key("Escape");
    expect(p.picker.querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(p.rows()).toHaveLength(9);
    expect(p.rows()[0]?.textContent).toContain("Fixture provider");
    await p.key("Escape");
    expect(document.activeElement).toBe(p.trigger);
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.open();
    expect(p.picker.querySelector<HTMLInputElement>("input")!.value).toBe("");
    expect(p.rows()).toHaveLength(9);
  });

  it.each([
    ["case composition", "J\u030C", "ǰ"],
    ["full-width input", " ＣＡＦＥ ", "Cafe"],
    ["mixed literal and folded terms", "ＣＡＦＥ ｶﾞｲﾄ", "Cafe ｶﾞｲﾄﾞ"],
    ["unfinished half-width input", "ｶﾞｲﾄ", "ｶﾞｲﾄﾞ"],
    ["half-width input", "ｶﾞｲﾄﾞ", "ガイド"],
    ["NFC", "MÜNCHEN", "Mu\u0308nchen"],
    ["NFD", "MU\u0308NCHEN", "München"],
  ])(
    "matches %s searches across option fields without rewriting values",
    async (_, query, text) => {
      const reference = `fixture/${text}`;
      const p = await mount({
        value: "label",
        searchable: "always",
        options: [
          { value: "label", label: text },
          { value: reference, label: "Reference" },
          { value: "description", label: "Description", description: text },
          { value: "group", label: "Grouped" },
        ],
        groupBy: (option) => (option.value === "group" ? { id: "group", label: text } : undefined),
      });
      await p.open();
      const input = await p.search("Reference");
      const active = () => document.getElementById(input.getAttribute("aria-activedescendant")!);
      await waitForSolid(() => expect(active()?.dataset.value).toBe(reference));
      expect((await p.search(query)).value).toBe(query);
      expect(p.rows().map((row) => row.dataset.value)).toEqual([
        "label",
        reference,
        "description",
        "group",
      ]);
      await p.key("ArrowDown");
      await p.key("ArrowDown");
      await waitForSolid(() => expect(active()?.dataset.value).toBe("group"));
      p.rows()[1]!.click();
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith(reference);
    },
  );

  it("commits a windowed keyboard choice without checking unrelated disabled states", async () => {
    const choices = Array.from({ length: 256 }, (_, index) => ({
      value: `model-${index}`,
      label: `Model ${index}`,
      get disabled() {
        return index === 201;
      },
    }));
    const p = await mount({ options: choices, value: "model-200", windowed: () => "" });
    await p.open();
    const input = p.picker.querySelector("input")!;
    await p.key("ArrowDown");
    await waitForSolid(() => {
      const active = document.getElementById(input.getAttribute("aria-activedescendant")!);
      expect(active?.dataset.value).toBe("model-202");
    });
    using offscreen = vi.spyOn(choices[100]!, "disabled", "get");
    await p.key("Enter");
    await waitForSolid(() =>
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("model-202"),
    );
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
    expect(offscreen).not.toHaveBeenCalled();
  });

  it("commits an enabled visible choice once and skips disabled keyboard rows", async () => {
    const p = await mount();
    await p.open();
    await p.search("aurora");
    await p.key("ArrowDown");
    await p.key("Enter");
    await waitForSolid(() =>
      expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith("fixture/aurora-large"),
    );
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not select disabled rows or a row removed by a catalog refresh", async () => {
    const p = await mount();
    await p.open();
    const [, removed, disabled] = p.rows();
    if (!removed || !disabled) {
      throw new Error("Expected enabled and disabled model rows");
    }
    disabled.click();
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.search("aurora");
    await p.update({
      options: options.filter((option) => option.value !== "fixture/aurora-large"),
    });
    expect(p.picker.querySelector<HTMLInputElement>("input")!.value).toBe("aurora");
    removed.click();
    await p.key("Enter");
    expect(p.params.onChange).not.toHaveBeenCalled();
    await p.key("Escape");
    await p.key("Escape");
    await p.open();
    expect(p.picker.querySelector("input")).toBeNull();
    expect(p.rows()).toHaveLength(8);
  });

  it.each(["flat", "grouped", "windowed", "page"])(
    "keeps no-match feedback at the list origin and leaves editing keys alone (%s)",
    async (presentation) => {
      const { page } = await import("vitest/browser");
      const initialViewport = { width: innerWidth, height: innerHeight };
      onTestFinished(() => page.viewport(initialViewport.width, initialViewport.height));
      await page.viewport(390, 844);
      const p = await mount({
        sheet: presentation === "page",
        groupBy: presentation === "grouped" ? () => ({ id: "models", label: "Models" }) : undefined,
        options:
          presentation === "windowed"
            ? [
                ...options,
                ...Array.from({ length: 101 }, (_, i) => ({
                  value: `extra-${i}`,
                  label: `Extra ${i}`,
                })),
              ]
            : options,
        windowed: presentation === "windowed" ? () => "" : undefined,
      });
      p.container.style.cssText = "position:relative;height:700px";
      await p.open();
      const menu = p.picker.querySelector<HTMLElement>(".picker-select__menu")!;
      await expect.element(menu).toBeVisible();
      await Promise.all(menu.getAnimations().map((animation) => animation.finished));
      await p.search("Aurora Large");
      await expect.poll(() => p.rows().length).toBe(1);
      const resultTop = p.picker
        .querySelector(".picker-select__options")!
        .getBoundingClientRect().top;
      const sheetHeight = menu.getBoundingClientRect().height;
      await p.search("not-present");
      expect(p.rows()).toHaveLength(0);
      expect(p.picker.querySelector<HTMLElement>('[role="status"]')!.hidden).toBe(false);
      expect(p.picker.querySelector('[role="status"]')!.textContent?.trim()).toBe("No matches");
      await expect
        .poll(() => p.picker.querySelector('[role="status"]')!.getBoundingClientRect().top)
        .toBeCloseTo(resultTop, 0);
      expect(menu.getBoundingClientRect().height).toBeCloseTo(sheetHeight, 0);
      expect((await p.key(" ")).defaultPrevented).toBe(false);
      expect((await p.key("Home")).defaultPrevented).toBe(false);
      expect((await p.key("Enter", { isComposing: true })).defaultPrevented).toBe(false);
      expect(p.params.onChange).not.toHaveBeenCalled();
      const shortcut = vi.fn();
      p.container.addEventListener("keydown", shortcut);
      await p.key("x");
      expect(shortcut).not.toHaveBeenCalled();
    },
  );

  it("keeps short menus compact, supports typeahead, and retains empty/unknown values", async () => {
    const p = await mount({
      value: "retired/model",
      options: [
        { value: "", label: "Automatic" },
        { value: "new/model", label: "New model" },
      ],
    });
    await p.key("ArrowDown");
    expect(p.picker.querySelector("input")).toBeNull();
    expect(p.trigger.textContent).toContain("retired/model");
    await p.key("a");
    await p.key("Enter");
    await waitForSolid(() => expect(p.params.onChange).toHaveBeenCalledExactlyOnceWith(""));
  });

  it("does not write on outside dismissal, disables an open picker, and closes on disconnect", async () => {
    const p = await mount();
    await p.open();
    await p.search("aurora");
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    await p.picker.updateComplete;
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
    await p.open();
    await p.update({ disabled: true });
    expect(p.trigger.disabled).toBe(true);
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
    expect(p.params.onChange).not.toHaveBeenCalled();
    p.picker.remove();
    p.container.append(p.picker);
    await p.picker.updateComplete;
    expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("cancels an armed submenu hover timer when its owner unmounts", async () => {
    const p = await mount({ variant: "submenu" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(vi.getTimerCount()).toBe(0);
      p.trigger.parentElement!.dispatchEvent(
        new PointerEvent("pointerenter", { pointerType: "mouse" }),
      );
      expect(vi.getTimerCount()).toBe(1);
      expect(p.trigger.getAttribute("aria-expanded")).toBe("false");
      cleanupSolid();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      cleanupSolid();
      vi.useRealTimers();
    }
  });

  it("keeps optional badges after the copy and before the selection controls", async () => {
    const p = await mount({
      value: "voice",
      options: [
        { value: "voice", label: "Voice", description: "Ready", badgeText: "Local" },
        { value: "", label: "Default" },
      ],
    });
    expect(p.trigger.getAttribute("aria-label")).toBe("Model: Voice · Local");
    await p.open();
    const [voice, plain] = p.rows();
    const labelLeft = (row: HTMLElement) =>
      row.querySelector(".picker-select__label")!.getBoundingClientRect().left;
    expect(labelLeft(voice!)).toBe(labelLeft(plain!));
    expect(plain!.querySelector(".picker-select__badge")).toBeNull();
    for (const row of [voice!, p.trigger]) {
      const badge = row.querySelector(".picker-select__copy + .picker-select__badge");
      expect(badge?.textContent).toBe("Local");
      expect(badge?.nextElementSibling).toBe(row.lastElementChild);
    }
  });

  it("retains label styles, tooltips, and open effects", async () => {
    const onOpen = vi.fn();
    const p = await mount({
      options: [
        { value: "plain", label: "Plain" },
        { value: "styled", label: "Styled", labelStyle: "font-family: Georgia" },
      ],
      value: "plain",
      onOpen,
    });
    expect(onOpen).not.toHaveBeenCalled();
    await p.open();
    const labels = p.rows().map((row) => row.querySelector<HTMLElement>(".picker-select__label")!);
    expect(p.rows().map((row) => row.getAttribute("title"))).toEqual(["plain", "styled"]);
    expect(labels[0]?.hasAttribute("style")).toBe(false);
    expect(labels[1]?.style.fontFamily).toBe("Georgia");
    expect(onOpen).toHaveBeenCalledOnce();
  });
});
