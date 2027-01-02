import { createSignal } from "solid-js";
import { afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { page, server, userEvent } from "vitest/browser";
import { registerMenuShortcuts } from "../../../components/menu-shortcuts.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { focusChatComposerFromKeydown } from "../chat-pane-shared.ts";
import "../../../styles/base.css";
import "../../../styles/chat/composer.css";
import { focusComposerFromChrome } from "./chat-composer-dom.ts";
import {
  modelControlSelector,
  modelOption,
  modelPickerProps,
  waitForModelMenu,
} from "./chat-model-picker.test-support.tsx";
import { ChatModelPicker, ChatModelPickerPanel } from "./chat-model-picker.tsx";
import { ChatModelProviderRail } from "./chat-model-provider-rail.tsx";
import { installChatComposerPickerDismissal } from "./chat-picker-overlay.ts";
import { loadModelProviderOrder, saveModelProviderOrder } from "./model-provider-order.ts";

vi.mock("./model-provider-order.ts", { spy: true });

const container = document.createElement("div");
const getSearch = () => container.querySelector<HTMLInputElement>(modelControlSelector("search"))!;
const option = (value: string) =>
  container.querySelector<HTMLButtonElement>(modelControlSelector("option", value))!;
let dispose: (() => void) | undefined;
beforeAll(() => import("./chat-model-picker-panel.tsx"));
afterEach(() => {
  dispose?.();
  container.replaceChildren();
  container.remove();
});

function mountPicker(optionsReady = true) {
  document.body.append(container);
  dispose = installChatComposerPickerDismissal(document);
  const modelOptions = ["Alpha", "Beta", "Gamma"].map((label) =>
    modelOption(label === "Gamma" ? "other" : "example", label.toLowerCase(), { label }),
  );
  const params = modelPickerProps({
    selectedModelValue: "example/alpha",
    triggerModelLabel: "Alpha",
    modelOptions: optionsReady ? modelOptions : [],
    onOpenChange: vi.fn(),
  });
  let update!: () => void;
  let composer!: HTMLTextAreaElement;
  mountSolid(
    () => {
      const [props, setProps] = createSignal(params);
      update = () => {
        setProps(() => ({ ...params }));
        flush();
      };
      return (
        <div
          class="agent-chat__input"
          onPointerDown={(event) => focusComposerFromChrome(event, true, composer)}
          onClick={(event) => focusComposerFromChrome(event, true, composer)}
        >
          <div class="agent-chat__composer-combobox">
            <textarea ref={(element) => (composer = element)} />
          </div>
          <ChatModelPicker {...props()} />
        </div>
      );
    },
    { container },
  );
  flush();
  const redirectTyping = (event: KeyboardEvent) =>
    focusChatComposerFromKeydown(container, event, composer);
  document.addEventListener("keydown", redirectTyping, true);
  onTestFinished(() => document.removeEventListener("keydown", redirectTyping, true));
  const picker = container.querySelector("details")!;
  const trigger = picker.querySelector("summary")!;
  const toggle = async (activate: () => Promise<void>) => {
    const toggled = new Promise<void>((resolve) => {
      picker.addEventListener("toggle", () => resolve(), { once: true });
    });
    await activate();
    await toggled;
    flush();
    await new Promise(requestAnimationFrame);
    if (picker.open) {
      await vi.dynamicImportSettled();
      await waitForModelMenu(picker);
      if (params.modelOptions.length) {
        await waitForSolid(() =>
          expect(picker.querySelector("[data-chat-model-option]")).not.toBeNull(),
        );
      }
    }
  };
  const open = () => toggle(() => page.getByText("Alpha", { exact: true }).first().click());
  return { params, update, picker, trigger, composer, toggle, modelOptions, open };
}

it("uses slash to focus open picker search without editing the composer", async () => {
  const { open, trigger, composer } = mountPicker();
  composer.value = "Keep this draft";
  await open();
  const search = getSearch();
  for (const target of [
    trigger,
    option("example/beta"),
    container.querySelector<HTMLElement>('[role="tab"]')!,
  ]) {
    target.focus();
    await userEvent.keyboard("/");
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    expect(composer.value).toBe("Keep this draft");
  }
  await userEvent.keyboard("/");
  expect(search.value).toBe("/");
  expect(composer.value).toBe("Keep this draft");
});

it("keeps numeric shortcuts functional without visible keycaps", async () => {
  const { params, picker, trigger, open, composer } = mountPicker();
  composer.value = "Keep this draft";
  await open();
  trigger.focus();
  expect(picker.querySelector("kbd")).toBeNull();
  expect(option("example/beta").getAttribute("aria-keyshortcuts")).toBe(
    "2 Alt+ArrowUp Alt+ArrowDown",
  );
  await userEvent.keyboard("2");
  expect(params.onModelSelect).toHaveBeenCalledExactlyOnceWith("example/beta", "main", undefined);
  expect(composer.value).toBe("Keep this draft");
});

it("finds only the routed Opus when searching by provider and partial model name", async () => {
  const { params, update, open } = mountPicker();
  const id = "anthropic/claude-opus-5";
  const routed = `clawrouter/${id}`;
  params.modelOptions = [
    modelOption("clawrouter", id, { label: "Claude Opus" }),
    modelOption("anthropic", "claude-opus-5", { label: "Claude Opus" }),
    modelOption("clawrouter", "google/gemini", { label: "Gemini" }),
  ];
  update();
  await open();
  await page.getByRole("combobox", { name: "Search models" }).fill("clawrouter opu");
  expect(
    Array.from(
      container.querySelectorAll<HTMLElement>("[data-chat-model-option]"),
      (row) => row.dataset.chatModelOption,
    ),
  ).toEqual([routed]);
  await userEvent.click(option(routed));
  expect(params.onModelSelect).toHaveBeenCalledExactlyOnceWith(routed, "main", undefined);
});

it("centers provider icons with their model labels in search results", async () => {
  const { params, update, open, picker } = mountPicker();
  params.modelOptions = [
    modelOption("openai", "sol", { label: "Example Sol" }),
    modelOption("clawrouter", "astra", { label: "Example Astra" }),
  ];
  params.selectedModelValue = "openai/sol";
  update();
  await open();
  await page.getByRole("combobox", { name: "Search models" }).fill("Example");
  const pickerSurface = picker.querySelector<HTMLElement>(".chat-picker-overlay")!;
  await Promise.all(pickerSurface.getAnimations().map((animation) => animation.finished));
  for (const value of ["openai/sol", "clawrouter/astra"]) {
    const row = option(value);
    const icon = row.querySelector<HTMLElement>(".provider-brand-icon")!.getBoundingClientRect();
    const label = row.querySelector<HTMLElement>(".chat-controls__model-option-name")!;
    const name = label.getBoundingClientRect();
    try {
      expect(Math.abs(icon.y + icon.height / 2 - name.y - name.height / 2)).toBeLessThan(0.5);
    } catch (error) {
      const style = getComputedStyle(label);
      const surface = row.closest<HTMLElement>(".chat-picker-overlay")!;
      console.error(
        "Model picker alignment diagnostics",
        JSON.stringify({
          value,
          browser: server.browser,
          devicePixelRatio: window.devicePixelRatio,
          fontsStatus: document.fonts.status,
          icon: icon.toJSON(),
          name: name.toJSON(),
          lineHeight: style.lineHeight,
          fontFamily: style.fontFamily,
          rowAlignItems: getComputedStyle(row).alignItems,
          overlayPhase: surface.dataset.phase,
          overlayTransform: getComputedStyle(surface).transform,
          overlayAnimations: surface.getAnimations().map((animation) => ({
            playState: animation.playState,
            currentTime: animation.currentTime,
            timing: animation.effect?.getComputedTiming(),
          })),
        }),
      );
      throw error;
    }
    expect(name.x - icon.right).toBeGreaterThanOrEqual(6);
  }
});

it("leaves touch pointerdown uncancelled for native model-picker activation", () => {
  const { composer, trigger } = mountPicker();
  composer.value = "Keep this draft";
  composer.focus();
  const touch = new PointerEvent("pointerdown", {
    bubbles: true,
    cancelable: true,
    composed: true,
    button: 0,
    pointerType: "touch",
  });

  trigger.dispatchEvent(touch);

  expect(touch.defaultPrevented).toBe(false);
  expect(composer.value).toBe("Keep this draft");
});

it("opens during activation and preserves filter focus and query across catalog rerenders", async () => {
  const { composer, open, params, update, trigger } = mountPicker();
  expect(container.querySelector<HTMLElement>(modelControlSelector("option"))).toBeNull();
  expect(container.querySelector(".chat-controls__model-menu")).toBeNull();
  let visibleAtActivation = false;
  container.addEventListener(
    "click",
    () => {
      queueMicrotask(() => {
        visibleAtActivation = container
          .querySelector("[data-anchored-overlay]")!
          .matches(":popover-open");
      });
    },
    { once: true },
  );
  composer.value = "Keep this draft";
  composer.focus();
  await open();
  const search = getSearch();
  expect(visibleAtActivation).toBe(true);
  expect(params.onOpenChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(document.activeElement).toBe(search);
  await userEvent.keyboard("beta");
  expect(search.value).toBe("beta");
  expect(composer.value).toBe("Keep this draft");
  expect(option("example/alpha")).toBeNull();
  await waitForSolid(() => expect(option("example/beta")).toMatchObject({ hidden: false }));
  const beta = option("example/beta");
  expect(beta.checkVisibility()).toBe(true);
  beta.focus();
  expect(document.activeElement).toBe(beta);
  params.modelOptions = params.modelOptions.toReversed();
  params.selectedModelValue = "other/gamma";
  update();
  await Promise.resolve();
  expect(document.activeElement).toBe(beta);
  expect(option("example/beta")).toBe(beta);
  expect(search.value).toBe("beta");
  expect(
    [...container.querySelectorAll<HTMLElement>("[data-chat-model-provider-group]")].map(
      (group) => group.dataset.chatModelProviderGroup,
    ),
  ).toEqual(["other", "example"]);
  trigger.focus();
  await userEvent.keyboard("1");
  expect(params.onModelSelect).toHaveBeenCalledWith("example/beta", "main", undefined);
});

it("keeps the picker open when clicking its provider title and blank space", async () => {
  const { picker, open, composer, params } = mountPicker();
  composer.value = "Keep this draft";
  await open();
  const label = picker.querySelector<HTMLElement>(".chat-controls__provider-label")!;
  await userEvent.click(label);
  expect(picker.open).toBe(true);
  expect(document.activeElement).not.toBe(composer);
  const menu = picker.querySelector<HTMLElement>(".chat-controls__model-menu")!;
  await userEvent.click(menu, { position: { x: menu.clientWidth / 2, y: 4 } });
  expect(picker.open).toBe(true);
  expect(document.activeElement).not.toBe(composer);
  expect(composer.value).toBe("Keep this draft");
  expect(params.onModelSelect).not.toHaveBeenCalled();
  await userEvent.click(getSearch());
  await userEvent.keyboard("beta");
  await waitForSolid(() => expect(option("example/beta")?.checkVisibility()).toBe(true));
  await userEvent.click(option("example/beta"));
  expect(params.onModelSelect).toHaveBeenCalledWith("example/beta", "main", undefined);
  expect(picker.open).toBe(false);
});

it("does not highlight an unselected model until keyboard navigation", async () => {
  const { picker, open, params, toggle, trigger } = mountPicker();
  await open();
  await page.getByRole("tab", { name: "other", exact: true }).click();
  const gamma = option("other/gamma");
  expect(gamma.getAttribute("aria-selected")).toBe("false");
  expect(gamma.hasAttribute("data-chat-model-highlighted")).toBe(false);
  expect(getSearch().getAttribute("aria-activedescendant")).toBeNull();
  await userEvent.click(getSearch());
  await userEvent.keyboard("{ArrowDown}");
  expect(gamma.hasAttribute("data-chat-model-highlighted")).toBe(true);
  expect(params.onModelSelect).not.toHaveBeenCalled();
  await toggle(() => userEvent.click(trigger));
  await toggle(() => userEvent.click(trigger));
  expect(picker.querySelector("[data-chat-model-highlighted]")).toBeNull();
});

it("clears the active descendant when a catalog refresh removes the filtered choice", async () => {
  const { open, params, update } = mountPicker();
  await open();
  const search = getSearch();
  await userEvent.keyboard("beta");
  const highlighted = container.querySelector<HTMLElement>(modelControlSelector("highlighted"))!;
  expect(highlighted.textContent).toContain("Beta");
  expect(search.getAttribute("aria-activedescendant")).toBe(highlighted.id);
  params.modelOptions = params.modelOptions.filter((row) => row.value !== "example/beta");
  update();
  await Promise.resolve();
  expect(search.value).toBe("beta");
  expect(search.hasAttribute("aria-activedescendant")).toBe(false);
  expect(container.querySelector<HTMLElement>(modelControlSelector("highlighted"))).toBeNull();
});

it("keeps a disabled picker closed on keyboard activation", async () => {
  const { picker, trigger, params, update } = mountPicker();
  params.disabled = true;
  update();
  trigger.focus();
  await userEvent.keyboard("{Enter}");
  expect(picker.open).toBe(false);
  expect(params.onOpenChange).not.toHaveBeenCalled();
});

it("leaves digit shortcuts to a nested native menu", async () => {
  const { picker, open, params, trigger } = mountPicker();
  await open();
  const menu = document.createElement("div");
  menu.role = "menu";
  menu.popover = "manual";
  menu.innerHTML = '<button role="menuitem" data-shortcut="2">Nested choice</button>';
  const item = menu.querySelector("button")!;
  const releaseShortcut = registerMenuShortcuts(menu, () => [{ element: item, key: "2" }]);
  picker.querySelector(".chat-controls__model-menu")!.append(menu);
  menu.showPopover();
  item.focus();
  await userEvent.keyboard("2");
  expect(params.onModelSelect).not.toHaveBeenCalled();
  expect(picker.open).toBe(true);
  menu.hidePopover();
  releaseShortcut();
  menu.remove();
  trigger.focus();
  expect(document.activeElement).toBe(trigger);
  expect(option("example/beta").getAttribute("aria-keyshortcuts")?.split(" ")).toContain("2");
  await userEvent.keyboard("2");
  expect(params.onModelSelect).toHaveBeenCalledWith("example/beta", "main", undefined);
});

it("focuses the filter on keyboard open and reopen, and returns Escape to the trigger", async () => {
  const { picker, trigger, params, toggle } = mountPicker();
  trigger.focus();
  for (const key of ["{Enter}", " "]) {
    await toggle(() => userEvent.keyboard(key));
    const search = picker.querySelector<HTMLInputElement>(modelControlSelector("search"))!;
    expect(document.activeElement).toBe(search);
    await userEvent.keyboard("beta");
    await userEvent.keyboard("{Escape}");
    expect(search.value).toBe("");
    expect(picker.open).toBe(true);
    expect(document.activeElement).toBe(search);
    await toggle(() => userEvent.keyboard("{Escape}"));
    expect(picker.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  }
  expect(params.onModelSelect).not.toHaveBeenCalled();
});

it("leaves modified arrows to native text editing in model search", async () => {
  const { params, update, open } = mountPicker();
  params.modelOptions = [
    ...params.modelOptions,
    modelOption("other", "gamma-mini", { label: "Gamma Mini" }),
  ];
  update();
  const selectionAfter = async (input: HTMLInputElement, keys: string) => {
    input.setSelectionRange(2, 2);
    await userEvent.keyboard(keys);
    return [input.selectionStart, input.selectionEnd];
  };
  const native = document.createElement("input");
  native.type = "search";
  native.value = "Gamma";
  container.append(native);
  native.focus();
  const cases = [];
  for (const modifier of ["Shift", "Control", "Alt", "Meta"]) {
    for (const arrow of ["ArrowDown", "ArrowUp"]) {
      const keys = `{${modifier}>}{${arrow}}{/${modifier}}`;
      cases.push({ keys, expected: await selectionAfter(native, keys) });
    }
  }

  await open();
  const search = getSearch();
  search.focus();
  await userEvent.keyboard(native.value);
  const gamma = option("other/gamma").id;
  expect(search.getAttribute("aria-activedescendant")).toBe(gamma);
  for (const { keys, expected } of cases) {
    expect(await selectionAfter(search, keys), keys).toEqual(expected);
    expect(search.getAttribute("aria-activedescendant"), keys).toBe(gamma);
  }
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(params.onModelSelect).toHaveBeenCalledExactlyOnceWith(
    "other/gamma-mini",
    "main",
    undefined,
  );
});

it("preserves composition ownership and ordinary model-search keyboard behavior", async () => {
  const { picker, trigger, params, update, open, toggle } = mountPicker();
  const onModelSelect = vi.fn(async () => {});
  params.onModelSelect = onModelSelect;
  params.modelOptions = [
    modelOption("example", "alpha", { label: "Alpha" }),
    modelOption("other", "gamma", { label: "Gamma" }),
    modelOption("other", "delta", { label: "Delta" }),
  ];
  update();
  for (const composition of ["active", "keyCode229", "none"]) {
    for (const key of ["Enter", "Escape", "ArrowDown", "ArrowUp"]) {
      const label = `${composition} ${key}`;
      await open();
      await vi.waitFor(() =>
        expect(picker.querySelectorAll("[data-chat-model-option]"), label).toHaveLength(1),
      );
      const other = picker.querySelector<HTMLButtonElement>(
        '[data-chat-model-provider-toggle="other"]',
      )!;
      if (key.startsWith("Arrow")) {
        await userEvent.click(other);
      }
      const search = getSearch();
      const query = key.startsWith("Arrow") ? "" : "gamma";
      if (query) {
        search.value = query;
        search.dispatchEvent(new InputEvent("input", { bubbles: true }));
        flush();
      }
      await vi.waitFor(() =>
        expect(picker.querySelectorAll("[data-chat-model-option]"), label).toHaveLength(
          key.startsWith("Arrow") ? 2 : 1,
        ),
      );
      search.focus();
      const highlighted = search.getAttribute("aria-activedescendant");
      expect(Boolean(highlighted), label).toBe(Boolean(query));
      const event = new KeyboardEvent("keydown", {
        key,
        isComposing: composition === "active",
        keyCode: composition === "keyCode229" ? 229 : 0,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      onModelSelect.mockClear();
      const dispatch = async () => {
        search.dispatchEvent(event);
        flush();
      };
      if (composition === "none" && key === "Enter") {
        await toggle(dispatch);
      } else {
        await dispatch();
      }
      if (composition !== "none") {
        expect.soft(event.defaultPrevented, label).toBe(false);
        expect.soft(picker.open, label).toBe(true);
        expect.soft(search.value, label).toBe(query);
        expect.soft(search.getAttribute("aria-activedescendant"), label).toBe(highlighted);
        expect.soft(onModelSelect, label).not.toHaveBeenCalled();
      } else {
        expect(event.defaultPrevented, label).toBe(true);
        if (key === "Enter") {
          expect(onModelSelect, label).toHaveBeenCalledExactlyOnceWith(
            "other/gamma",
            "main",
            undefined,
          );
          expect(picker.open, label).toBe(false);
        } else {
          expect(picker.open, label).toBe(true);
          expect(onModelSelect, label).not.toHaveBeenCalled();
          if (key === "Escape") {
            expect(search.value, label).toBe("");
            await toggle(() => userEvent.keyboard("{Escape}"));
            expect(picker.open, label).toBe(false);
          } else {
            expect(search.getAttribute("aria-activedescendant"), label).not.toBe(highlighted);
          }
        }
      }
      if (picker.open) {
        search.value = "";
        search.dispatchEvent(new InputEvent("input", { bubbles: true }));
        flush();
        if (other.ariaSelected === "true") {
          await userEvent.click(
            picker.querySelector<HTMLButtonElement>('[data-chat-model-provider-toggle="example"]')!,
          );
        }
        await toggle(() => userEvent.click(trigger));
        expect(picker.open, label).toBe(false);
      }
    }
  }
});

it.each([
  [true, "closed"],
  [true, "removed"],
  [true, "focus moved"],
  [false, "open"],
  [false, "closed"],
  [false, "removed"],
  [false, "focus moved"],
] as const)("guards autofocus: ready=%s, picker=%s", async (ready, state) => {
  const { picker, trigger, composer, toggle, open, params, modelOptions, update } =
    mountPicker(ready);
  const interrupt = () => {
    if (state === "closed") {
      picker.open = false;
    } else if (state === "removed") {
      picker.remove();
    }
    composer.focus();
  };
  if (ready) {
    picker.addEventListener("toggle", interrupt, { once: true });
    await open();
    expect(document.activeElement).toBe(composer);
    return;
  }
  trigger.focus();
  await toggle(() => userEvent.keyboard("{Enter}"));
  expect(picker.querySelector<HTMLElement>(modelControlSelector("search"))).toBeNull();
  if (state === "closed") {
    await toggle(() => userEvent.keyboard("{Escape}"));
  } else if (state !== "open") {
    interrupt();
  }
  const previousFocus = document.activeElement;
  params.modelOptions = modelOptions;
  update();
  await new Promise(requestAnimationFrame);
  const search = picker.querySelector<HTMLInputElement>(modelControlSelector("search"))!;
  expect(search).not.toBeNull();
  expect(document.activeElement).toBe(state === "open" ? search : previousFocus);
});

it.each(["trigger", "Escape", "selection"])(
  "reopens on the selected model's provider after closing through %s",
  async (close) => {
    const { picker, trigger, toggle, open, update, params } = mountPicker();
    await open();
    const search = getSearch();
    const providerToggle = (provider: string) =>
      picker.querySelector<HTMLButtonElement>(`[data-chat-model-provider-toggle="${provider}"]`)!;
    const selectedToggle = providerToggle("example"),
      otherToggle = providerToggle("other");
    const expectExpanded = () =>
      expect([selectedToggle.ariaSelected, otherToggle.ariaSelected]).toEqual(["false", "true"]);
    await userEvent.click(selectedToggle);
    await userEvent.click(otherToggle);
    expectExpanded();
    await userEvent.click(search);
    await userEvent.keyboard("beta");
    expect(option("example/beta").hidden).toBe(false);
    update();
    await Promise.resolve();
    if (close === "trigger") {
      await toggle(() => userEvent.click(trigger));
    } else if (close === "Escape") {
      await userEvent.keyboard("{Escape}");
      await toggle(() => userEvent.keyboard("{Escape}"));
    } else {
      await toggle(() => page.getByText("Beta", { exact: true }).click());
      expect(params.onModelSelect).toHaveBeenCalledWith("example/beta", "main", undefined);
    }
    expect(picker.open).toBe(false);
    expect(search.value).toBe("");
    update();
    await toggle(() => userEvent.click(trigger));
    await vi.waitFor(() =>
      expect([
        providerToggle("example").ariaSelected,
        providerToggle("other").ariaSelected,
      ]).toEqual(["true", "false"]),
    );
    expect(option("other/gamma")).toBeNull();
  },
);

it("windows a large catalog while keeping keyboard choices and accessible positions live", async () => {
  const { params, update, open } = mountPicker();
  params.modelOptions = Array.from({ length: 1000 }, (_, index) =>
    modelOption("example", `model-${index}`, { label: `Model ${String(index).padStart(4, "0")}` }),
  );
  params.selectedModelValue = "example/model-0";
  update();
  await open();
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>("[data-chat-model-option]")];
  expect(rows()).toHaveLength(9);
  const more = await vi.waitFor(() => {
    const button = container.querySelector<HTMLButtonElement>("[data-chat-model-more-toggle]");
    expect(button?.checkVisibility()).toBe(true);
    return button!;
  });
  more.click();
  flush();
  const search = getSearch();
  search.focus();
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  flush();
  await vi.waitFor(() => {
    const active = document.getElementById(search.getAttribute("aria-activedescendant")!);
    expect(active?.getAttribute("data-chat-model-option")).toBe("example/model-999");
    expect(active?.getAttribute("aria-posinset")).toBe("991");
    expect(active?.getAttribute("aria-setsize")).toBe("991");
    const viewport = container.querySelector<HTMLElement>("[data-chat-model-window]")!;
    expect(viewport.scrollTop).toBeGreaterThan(0);
    const bounds = active!.getBoundingClientRect();
    const clip = viewport.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(clip.top);
    expect(bounds.bottom).toBeLessThanOrEqual(clip.bottom);
    const heading = container.querySelector<HTMLElement>("[data-chat-model-heading]")!;
    expect(heading.getBoundingClientRect().top).toBe(clip.top);
    expect(rows().length).toBeLessThan(40);
  });
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  flush();
  await vi.waitFor(() =>
    expect(
      document
        .getElementById(search.getAttribute("aria-activedescendant")!)
        ?.getAttribute("data-chat-model-option"),
    ).toBe("example/model-0"),
  );
  search.value = "Mode";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  const viewport = container.querySelector<HTMLElement>("[data-chat-model-window]")!;
  viewport.scrollTop = 800;
  await vi.waitFor(() =>
    expect(option("example/model-0").getBoundingClientRect().bottom).toBeLessThan(
      viewport.getBoundingClientRect().top,
    ),
  );
  search.value = "Model";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  await vi.waitFor(() => {
    const bounds = option("example/model-0").getBoundingClientRect();
    const clip = viewport.getBoundingClientRect();
    expect(bounds.top).toBeGreaterThanOrEqual(clip.top);
    expect(bounds.bottom).toBeLessThanOrEqual(clip.bottom);
  });
  search.value = "Model 0999";
  search.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
  await vi.waitFor(() =>
    expect(rows().map((row) => row.dataset.chatModelOption)).toEqual(["example/model-999"]),
  );
  expect(rows()[0]?.getAttribute("aria-setsize")).toBe("1");
  expect(search.getAttribute("aria-activedescendant")).toBe(rows()[0]?.id);
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(params.onModelSelect).toHaveBeenCalledWith("example/model-999", "main", undefined);
});

it.each(["center", "left", "right"])(
  "centers the picker when it fits and keeps the %s edge onscreen",
  async (position) => {
    await page.viewport(1280, 900);
    container.style.cssText =
      "position:fixed;bottom:16px;width:200px;" +
      (position === "center" ? "left:540px" : position === "left" ? "left:16px" : "right:16px");
    const { trigger, picker, toggle } = mountPicker();
    try {
      await toggle(async () => trigger.click());
      await vi.waitFor(() => {
        const panel = picker
          .querySelector<HTMLElement>(".chat-picker-overlay")!
          .getBoundingClientRect();
        const chip = trigger.getBoundingClientRect();
        expect(panel.left).toBeGreaterThanOrEqual(0);
        expect(panel.right).toBeLessThanOrEqual(1280);
        expect(panel.bottom).toBe(chip.top - 8);
        if (position === "center") {
          expect(Math.abs(panel.left + panel.width / 2 - chip.left - chip.width / 2)).toBeLessThan(
            1,
          );
        }
      });
    } finally {
      container.removeAttribute("style");
    }
  },
);

it("keeps the desktop panel fixed above its model chip across provider and search views", async () => {
  await page.viewport(1280, 900);
  container.style.cssText =
    "position:fixed;bottom:16px;right:16px;width:min(600px, calc(100vw - 32px))";
  const { toggle, trigger, picker } = mountPicker();
  try {
    await toggle(async () => trigger.click());
    const menu = picker.querySelector<HTMLElement>(".chat-controls__model-menu")!;
    const surface = picker.querySelector<HTMLElement>(".chat-picker-overlay")!;
    await vi.waitFor(() => {
      const panel = menu.getBoundingClientRect();
      const bounds = surface.getBoundingClientRect();
      expect(bounds.height).toBe(350);
      expect(bounds.bottom).toBe(trigger.getBoundingClientRect().top - 8);
      expect(panel.bottom).toBeLessThanOrEqual(bounds.bottom);
      expect(menu.scrollHeight).toBeLessThanOrEqual(menu.clientHeight);
      expect(option("example/beta").getBoundingClientRect().bottom).toBeLessThanOrEqual(
        panel.bottom - 8,
      );
    });
    const beta = option("example/beta");
    const background = getComputedStyle(beta).backgroundColor;
    const highlighted = getSearch().getAttribute("aria-activedescendant");
    await page.getByText("Beta", { exact: true }).hover();
    await vi.waitFor(() => expect(getComputedStyle(beta).backgroundColor).not.toBe(background));
    expect(getSearch().getAttribute("aria-activedescendant")).toBe(highlighted);
    await page.getByRole("tab", { name: "other", exact: true }).click();
    await vi.waitFor(() => expect(option("other/gamma")?.checkVisibility()).toBe(true));
    const search = getSearch();
    search.value = "no matching model";
    search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    await vi.waitFor(() => {
      expect(picker.querySelector('[role="tablist"]')).toBeNull();
      expect(
        picker.querySelector<HTMLElement>("[data-chat-model-search-empty]")?.checkVisibility(),
      ).toBe(true);
      expect(surface.getBoundingClientRect().height).toBe(350);
    });
  } finally {
    container.removeAttribute("style");
  }
});

function preserveProviderOrder() {
  const key = "openclaw.control.modelProviderOrder.v1";
  const savedOrder = localStorage.getItem(key);
  onTestFinished(() => {
    if (savedOrder === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, savedOrder);
    }
  });
}

function renderProviderOrder(providers: string[]) {
  const rail = mountSolid(() => (
    <ChatModelProviderRail
      providers={providers}
      presentation={() => undefined}
      targets={[]}
      disabled={false}
      onSelect={vi.fn()}
    />
  ));
  flush();
  return rail.getAllByRole("tab").map((tab) => tab.dataset.tabValue);
}

it.each([
  { saved: [], expected: ["c", "b", "a", "b", "c"] },
  { saved: ["missing", "b", "b"], expected: ["b", "b", "c", "a", "c"] },
])("renders duplicate providers in order with saved order $saved", ({ saved, expected }) => {
  preserveProviderOrder();
  saveModelProviderOrder(saved);
  expect(renderProviderOrder(["c", "b", "a", "b", "c"])).toEqual(expected);
});

it("bounds combined reads of saved and live provider IDs when rendering the rail", () => {
  const live = Array.from({ length: 40 }, (_, index) => `provider-${index}`);
  const saved = live.toReversed();
  let reads = 0;
  const counted = (ids: string[]) =>
    new Proxy(ids, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) {
          reads++;
        }
        return Reflect.get(target, key, receiver);
      },
    });
  const loadOrder = vi.mocked(loadModelProviderOrder);
  loadOrder.mockReturnValueOnce(counted(saved));
  onTestFinished(() => {
    loadOrder.mockReset();
  });
  expect(renderProviderOrder(counted(live))).toEqual(saved);
  expect(reads).toBeLessThanOrEqual(2 * (saved.length + live.length));
});

it("tracks live providers before and after a keyboard reorder without saving fixed tabs", async () => {
  preserveProviderOrder();
  saveModelProviderOrder([]);
  document.body.append(container);
  let update!: (ids: string[]) => void;
  mountSolid(
    () => {
      const [providers, setProviders] = createSignal(["a", "b"]);
      update = setProviders;
      return (
        <ChatModelProviderRail
          providers={providers()}
          favorites
          presentation={() => undefined}
          targets={[{ id: "team", label: "Team" }]}
          active="b"
          disabled={false}
          onSelect={vi.fn()}
        />
      );
    },
    { container },
  );
  flush();
  const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const values = () => tabs().map((tab) => tab.dataset.tabValue);
  expect(values()).toEqual(["$favorites", "a", "b", "target:team"]);
  update(["b", "c"]);
  flush();
  expect(values()).toEqual(["$favorites", "b", "c", "target:team"]);
  tabs()[1]!.focus();
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  flush();
  expect(values()).toEqual(["$favorites", "c", "b", "target:team"]);
  expect(loadModelProviderOrder()).toEqual(["c", "b"]);
  update(["d", "b", "a"]);
  flush();
  expect(values()).toEqual(["$favorites", "b", "d", "a", "target:team"]);
});

it("moves a provider to the destination of a native drag", async () => {
  await page.viewport(1280, 900);
  preserveProviderOrder();
  const { open } = mountPicker();
  await open();
  const tabs = page.getByRole("tab");
  await page.getByRole("tab", { name: "other" }).dropTo(page.getByRole("tab", { name: "example" }));
  await expect.element(tabs.first()).toHaveAccessibleName("other");
});

it.each(["cancel", "drop"])(
  "keeps the dragged provider visible and restores tabs on %s",
  async (end) => {
    await page.viewport(1280, 900);
    const { picker, open, params, update } = mountPicker();
    params.modelOptions.push(modelOption("third", "delta", { label: "Delta" }));
    update();
    await open();
    const tabs = [...picker.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(3);
    const selected = tabs[0]!;
    const dragged = tabs[1]!;
    preserveProviderOrder();
    const bounds = dragged.getBoundingClientRect();
    const point = { clientX: Math.round(bounds.x + 18), clientY: Math.round(bounds.y + 18) };
    const destination = { ...point, clientY: point.clientY + 40 };
    dragged.dispatchEvent(new DragEvent("dragstart", { ...point, bubbles: true }));
    flush();
    const target = () => document.elementFromPoint(destination.clientX, destination.clientY)!;
    target().dispatchEvent(new DragEvent("dragover", { ...destination, bubbles: true }));
    dragged.dispatchEvent(new DragEvent("drag", { bubbles: true }));
    flush();
    await vi.waitFor(() => {
      expect(dragged.checkVisibility({ checkOpacity: true })).toBe(true);
      expect(selected.ariaSelected).toBe("true");
    });
    if (end === "drop") {
      target().dispatchEvent(new DragEvent("dragover", { ...destination, bubbles: true }));
      flush();
      target().dispatchEvent(new DragEvent("drop", { ...destination, bubbles: true }));
    }
    dragged.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
    flush();
    await vi.waitFor(() => {
      for (const tab of tabs) {
        expect(tab.checkVisibility({ checkOpacity: true })).toBe(true);
      }
    });
    expect([...picker.querySelectorAll('[role="tab"]')].map((tab) => tab.ariaLabel)).toEqual(
      end === "drop" ? ["example", "third", "other"] : ["example", "other", "third"],
    );
  },
);

it("reveals the selected provider on open, vertical navigation and reorder", async () => {
  await page.viewport(1280, 900);
  const { picker, params, update, toggle, trigger } = mountPicker();
  preserveProviderOrder();
  params.modelOptions = Array.from({ length: 12 }, (_, index) =>
    modelOption(`provider-${index}`, "model", { label: `Model ${index}` }),
  );
  params.selectedModelValue = "provider-11/model";
  update();
  await toggle(async () => trigger.click());
  const rail = picker.querySelector<HTMLElement>('[role="tablist"]')!;
  const assertSelectedVisible = async () => {
    await vi.waitFor(() => {
      const selected = rail.querySelector<HTMLButtonElement>('[aria-selected="true"]')!;
      const bounds = rail.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      expect(item.top).toBeGreaterThanOrEqual(bounds.top - 1);
      expect(item.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
    });
  };
  await assertSelectedVisible();
  rail.querySelector<HTMLButtonElement>('[role="tab"]')!.focus();
  for (let index = 0; index < 11; index++) {
    await userEvent.keyboard("{ArrowDown}");
  }
  await assertSelectedVisible();
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await assertSelectedVisible();
  expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
});

it("opens account choices without covering model choices while closed", async () => {
  await page.viewport(1280, 900);
  const { picker, params, update, toggle, trigger } = mountPicker();
  params.accountSection = {
    prefetch: undefined,
    onClose() {},
    viewProps: (startIndex) => ({
      selectionKind: "automatic",
      disabled: false,
      selectedIdentity: "Current account",
      options: [{ value: "current", label: "Current account" }],
      currentValue: "current",
      open: false,
      error: null,
      loading: null,
      onNextPage: undefined,
      startIndex,
      onToggle() {},
      onSelect() {},
    }),
  };
  update();
  await toggle(async () => trigger.click());
  await vi.waitFor(() => {
    const model = option("example/beta");
    expect(model.checkVisibility()).toBe(true);
    expect(picker.querySelector(".chat-controls__account-popover")?.matches(":popover-open")).toBe(
      false,
    );
  });
  await page.getByRole("button", { name: "Account", exact: true }).click();
  expect(picker.querySelector(".chat-controls__account-popover")?.matches(":popover-open")).toBe(
    true,
  );
  expect(params.onModelSelect).not.toHaveBeenCalled();
});

it("opens the selected row's context menu without selecting its model", async () => {
  const { params, update, open, picker } = mountPicker();
  const onContextSelect = vi.fn(async () => {});
  params.contextWindow = {
    options: [
      { id: "272k", label: "272K", contextWindow: 272_000 },
      { id: "1m", label: "1M", contextWindow: 1_000_000 },
    ],
    selected: "272k",
    disabled: false,
    onSelect: onContextSelect,
  };
  update();
  await open();
  await page.getByRole("button", { name: "Context window: 272K" }).click();
  await expect.element(page.getByRole("menuitemradio", { name: "1M", exact: true })).toBeVisible();
  expect(params.onModelSelect).not.toHaveBeenCalled();
  await page.getByRole("menuitemradio", { name: "1M", exact: true }).click();
  expect(onContextSelect).toHaveBeenCalledExactlyOnceWith("1m", "main");
  expect(params.onModelSelect).not.toHaveBeenCalled();
  expect(picker.open).toBe(true);
  await page.getByRole("button", { name: "Context window: 272K" }).click();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("button", { name: "Context window: 272K" }))
    .toHaveAttribute("aria-expanded", "false");
  expect(picker.open).toBe(true);
});

it("explains every OpenAI runtime in segment order with the generic detail", async () => {
  const { params, update, open } = mountPicker();
  params.modelOptions = [
    modelOption("openai", "gpt-5-mini", { agentRuntimeId: "openclaw" }),
    modelOption("openai", "gpt-5-mini", { agentRuntimeId: "codex" }),
  ];
  params.selectedModelValue = "openai/gpt-5-mini";
  update();
  await open();
  await page.getByRole("button", { name: "Runs on", exact: true }).click();
  const card = container.querySelector<HTMLElement>(".chat-controls__runtime-details")!;
  expect(card.matches(":popover-open")).toBe(true);
  expect(
    [...container.querySelectorAll(".chat-controls__runtime-option")].map((el) => el.textContent),
  ).toEqual(["OpenClaw", "Codex"]);
  expect(
    [
      ...card.querySelectorAll(
        ".chat-controls__runtime-details-content > div:not(.chat-controls__runtime-details-header)",
      ),
    ].map((el) => [
      el.querySelector(".chat-controls__runtime-detail-label")?.textContent,
      el.querySelector(".chat-controls__runtime-detail-copy")?.textContent,
    ]),
  ).toEqual([
    ["OpenClaw", "Runs through the OpenClaw agent runtime and the account it uses."],
    ["Codex", "Runs through the Codex agent runtime and the account it uses."],
  ]);
});

it.each(["rejected", "external"] as const)(
  "keeps the authoritative runtime after a %s selection",
  async (outcome) => {
    const { params, update, open, picker } = mountPicker();
    params.modelOptions = ["openclaw", "codex"].map((runtime) =>
      modelOption("openai", "sample", {
        agentRuntime: runtime,
        agentRuntimeId: runtime,
        runtimeOverride: runtime,
      }),
    );
    params.selectedModelValue = "openai/sample";
    params.selectedAgentRuntime = "openclaw";
    params.onModelSelect = vi.fn(async () => outcome !== "rejected");
    update();
    await open();
    await userEvent.click(
      picker.querySelector<HTMLButtonElement>(
        '.chat-controls__runtime-option[data-chat-model-runtime="codex"]',
      )!,
    );
    expect(params.onModelSelect).toHaveBeenCalledWith("openai/sample", "main", "codex");
    if (outcome === "external") {
      params.selectedAgentRuntime = "codex";
      update();
      params.selectedAgentRuntime = "openclaw";
      update();
    }
    await vi.waitFor(() =>
      expect(
        picker
          .querySelector('.chat-controls__runtime-option[data-chat-model-runtime="openclaw"]')
          ?.getAttribute("aria-pressed"),
      ).toBe("true"),
    );
  },
);

it("keeps an unknown configured runtime distinct from explicit OpenClaw", async () => {
  const { params, update, open, picker } = mountPicker();
  params.modelOptions = [
    modelOption("openai", "sample", { agentRuntime: null }),
    ...["codex", "openclaw"].map((runtime) =>
      modelOption("openai", "sample", {
        agentRuntime: runtime,
        agentRuntimeId: runtime,
        runtimeOverride: runtime,
      }),
    ),
  ];
  params.selectedModelValue = "openai/sample";
  params.selectedAgentRuntime = "codex";
  update();
  await open();
  await userEvent.click(
    picker.querySelector<HTMLButtonElement>(
      '.chat-controls__runtime-option[data-chat-model-runtime="openclaw"]',
    )!,
  );
  expect(params.onModelSelect).toHaveBeenLastCalledWith("openai/sample", "main", "openclaw");
  const inherited = picker.querySelector<HTMLButtonElement>(
    '.chat-controls__runtime-option[data-chat-model-runtime=""]',
  )!;
  expect(inherited.textContent).toBe("Default");
  await userEvent.click(inherited);
  expect(params.onModelSelect).toHaveBeenLastCalledWith("openai/sample", "main", null);
});

it("switches an inherited Default model to an available runtime with one click", async () => {
  const { params, update, open, picker } = mountPicker();
  params.modelOptions = [
    modelOption("openai", "sample", {
      isDefault: true,
      commitValue: "",
      agentRuntime: "openclaw",
      agentRuntimeId: "openclaw",
    }),
    modelOption("openai", "sample", {
      agentRuntime: "codex",
      agentRuntimeId: "codex",
      runtimeOverride: "codex",
    }),
  ];
  params.selectedModelValue = "";
  update();
  await open();
  const runtime = picker.querySelector<HTMLButtonElement>(
    '.chat-controls__runtime-option[data-chat-model-runtime="codex"]',
  )!;
  expect(runtime.getAttribute("aria-disabled")).toBe("false");
  await userEvent.click(runtime);
  expect(params.onModelSelect).toHaveBeenCalledExactlyOnceWith("openai/sample", "main", "codex");
});

it.each([
  ["mistral", "acp-vibe"],
  ["opencode", "acp-opencode"],
  ["qwen", "acp-qwen"],
  ["github-copilot", "acp-copilot"],
])("opens one %s tab without changing the %s route", async (provider, harness) => {
  const { params, update, open, picker } = mountPicker();
  const native = modelOption(harness, "native");
  const direct = modelOption(provider, "direct");
  params.modelOptions = [native, direct, modelOption("other", "other")];
  params.selectedModelValue = native.value;
  update();
  await open();
  expect(picker.querySelector(modelControlSelector("provider-toggle", harness))).toBeNull();
  expect(
    picker
      .querySelector(modelControlSelector("provider-toggle", provider))
      ?.getAttribute("aria-selected"),
  ).toBe("true");
  expect(option(direct.value)).toBeVisible();
  await userEvent.click(option(native.value));
  expect(params.onModelSelect).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(picker.open).toBe(false));
  params.selectedModelValue = direct.value;
  update();
  await open();
  await userEvent.click(option(native.value));
  expect(params.onModelSelect).toHaveBeenCalledWith(native.value, "main", undefined);
});

it("keeps Vibe visible when the API provider is added without credentials", async () => {
  const { params, update, open, picker } = mountPicker();
  const vibe = modelOption("acp-vibe", "local");
  params.modelOptions = [vibe, modelOption("other", "other")];
  params.selectedModelValue = vibe.value;
  update();
  await open();
  expect(picker.querySelector(modelControlSelector("provider-toggle", "acp-vibe"))).toBeVisible();
  params.modelOptions = [
    modelOption("mistral", "direct", { disabled: true, unavailableReason: "missing-auth" }),
    ...params.modelOptions,
  ];
  update();
  await waitForSolid(() =>
    expect(picker.querySelector(modelControlSelector("provider-toggle", "mistral"))).toBeVisible(),
  );
  expect(picker.querySelector("[data-chat-model-auth-state]")).toBeNull();
  expect(option(vibe.value)).toBeVisible();
});

it.each([true, false])(
  "shows audio input only for available compatible choices (disabled: %s)",
  async (disabled) => {
    const { modelOptions, open } = mountPicker();
    Object.assign(modelOptions[1]!, { supportsAudio: true, disabled });
    await open();
    const beta = option("example/beta");
    expect(beta.textContent?.includes("Audio input")).toBe(!disabled);
    expect(beta.getAttribute("aria-label")?.includes("Audio input")).toBe(!disabled);
    expect(option("example/alpha").textContent).not.toContain("Audio input");
  },
);

it("accepts navigation as soon as search receives focus before the first panel mount", async () => {
  await ChatModelPickerPanel.preload();
  const { picker, params } = mountPicker();
  let hadOptionsAtFocus: boolean | undefined;
  picker.addEventListener("focusin", (event) => {
    if (event.target === getSearch()) {
      hadOptionsAtFocus = Boolean(option("example/alpha"));
      getSearch().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    }
  });
  await page.getByText("Alpha", { exact: true }).first().click();
  await waitForModelMenu(picker);
  expect(hadOptionsAtFocus).toBe(false);
  expect(document.activeElement).toBe(getSearch());
  await userEvent.keyboard("{Enter}");
  expect(params.onModelSelect).toHaveBeenCalledExactlyOnceWith("example/beta", "main", undefined);
});
