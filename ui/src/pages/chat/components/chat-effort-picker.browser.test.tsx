import { createSignal } from "solid-js";
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { createDeferred } from "../../../../../test/helpers/promise.ts";
import { installTitleTooltips } from "../../../components/tooltip-title.ts";
import { resolveDaybreakAccessProgram } from "../../../lib/chat/daybreak-access-program.ts";
import {
  resolveChatFastModeSelectState,
  type ChatFastModeSelectState,
} from "../../../lib/chat/model-select-state.ts";
import { resolveChatThinkingSelectState } from "../../../lib/chat/thinking.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { emulateOverlayMedia } from "../../../test-helpers/overlay-browser-media.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import "../../../styles/base.css";
import "../../../styles/chat/composer.css";
import "../../../styles/chat/composer-surface.css";
import { focusComposerFromChrome } from "./chat-composer-dom.ts";
import { ChatEffortPicker } from "./chat-effort-picker.tsx";
import { installChatComposerPickerDismissal } from "./chat-picker-overlay.ts";

let host: HTMLDivElement | undefined;
let updatePicker: ((props: Parameters<typeof ChatEffortPicker>[0]) => void) | undefined;
const speed = (value: string) =>
  host!.querySelector<HTMLButtonElement>(`[data-chat-speed-option="${value}"]`)!;
const summary = () => host!.querySelector("summary")!;

function speedState(
  mode: boolean | "ultrafast",
  tiers?: string[],
  supportsFastMode = true,
  inherited = false,
) {
  return resolveChatFastModeSelectState({
    connected: true,
    gatewayAvailable: true,
    loading: false,
    sessionsResult: null,
    currentModelOverride: "openai/model",
    fastModeTarget: {
      model: "model",
      modelProvider: "openai",
      ...(inherited ? { effectiveFastMode: mode } : { fastMode: mode }),
    },
    catalog: [
      {
        id: "model",
        name: "Model",
        provider: "openai",
        available: true,
        supportsFastMode,
        ...(!inherited && { supportsServiceTierRecovery: true }),
        serviceTiers: tiers,
      },
    ],
  });
}

const speedFixture = (state: ChatFastModeSelectState) =>
  fixture(["low", "medium", "high"], "high", false, state);

afterEach(() => {
  if (host) {
    updatePicker = undefined;
    host.remove();
    host = undefined;
  }
  document.documentElement.removeAttribute("data-theme-mode");
});

async function fixture(
  levels: Array<string | { id: string; label: string }>,
  value: string,
  inherited = false,
  fastMode?: ChatFastModeSelectState,
  open = true,
  accessProgram?: Parameters<typeof ChatEffortPicker>[0]["accessProgram"],
) {
  host ??= document.body.appendChild(document.createElement("div"));
  const onThinkingSelect = vi.fn(async () => undefined);
  const onFastModeSelect = vi.fn(async () => undefined);
  const next: Parameters<typeof ChatEffortPicker>[0] = {
    accessProgram,
    disabled: false,
    thinkingDisabled: false,
    sessionKey: "effort-preview",
    thinking: resolveChatThinkingSelectState({
      catalog: [],
      sessionKey: "effort-preview",
      sessionsResult: null,
      session: {
        thinkingLevel: inherited ? undefined : value,
        thinkingDefault: inherited ? value : "low",
        thinkingLevels: levels.map((level) =>
          typeof level === "string" ? { id: level, label: level } : level,
        ),
      },
    }),
    fastMode: fastMode ?? {
      active: false,
      currentOverride: "",
      persistedOverride: "",
      disabled: true,
      label: "Off",
      nextValue: "on",
      supported: false,
    },
    onFastModeSelect,
    onThinkingSelect,
  };
  if (updatePicker) {
    updatePicker(next);
  } else {
    mountSolid(
      () => {
        const [props, setProps] = createSignal(next);
        updatePicker = (nextProps) => setProps(() => nextProps);
        return <ChatEffortPicker {...props()} />;
      },
      { container: host },
    );
  }
  flush();
  const details = host.querySelector("details")!;
  if (open && !details.open) {
    const opened = new Promise<void>((resolve) => {
      details.addEventListener("toggle", () => resolve(), { once: true });
    });
    details.open = true;
    // The details toggle commits its native top-layer surface.
    await opened;
  }
  expect(host.querySelector("[data-anchored-overlay]")!.matches(":popover-open")).toBe(open);
  await expect
    .poll(
      () => host?.querySelector<HTMLInputElement>("input[type=range]")?.checkVisibility() ?? false,
    )
    .toBe(open && levels.length > 1);
  return {
    input: host.querySelector<HTMLInputElement>("input[type=range]")!,
    onThinkingSelect,
    onFastModeSelect,
  };
}

describe("effort selection", () => {
  it("returns Escape to its trigger after pointer and keyboard reopening with title tooltips", async () => {
    await fixture(["low", "medium", "high"], "high", false, undefined, false);
    const composer = host!;
    composer.classList.add("agent-chat__input");
    const details = composer.querySelector("details")!;
    const trigger = details.querySelector("summary")!;
    const surface = details.querySelector<HTMLElement>("[data-anchored-overlay]")!;
    const inputWrapper = document.createElement("div");
    inputWrapper.className = "agent-chat__composer-combobox";
    const textarea = document.createElement("textarea");
    inputWrapper.append(textarea);
    composer.prepend(inputWrapper);
    onTestFinished(installChatComposerPickerDismissal(document));
    onTestFinished(installTitleTooltips(document));
    const focusComposer = (event: MouseEvent | PointerEvent) =>
      focusComposerFromChrome(event, true, textarea);
    const lifetime = new AbortController();
    composer.addEventListener("pointerdown", focusComposer, { signal: lifetime.signal });
    composer.addEventListener("click", focusComposer, { signal: lifetime.signal });
    onTestFinished(() => lifetime.abort());
    textarea.focus();
    await page.elementLocator(trigger).click();
    await expect.poll(() => surface.matches(":popover-open")).toBe(true);
    expect(document.activeElement).toBe(textarea);
    await expect
      .poll(() => surface.getAnimations().every((animation) => animation.playState === "finished"))
      .toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => details.open).toBe(false);
    await userEvent.keyboard("{Enter}");
    // A visible slider proves the reopen and waits out the lazy panel chunk before Tab.
    const range = () => host!.querySelector<HTMLInputElement>("input[type=range]");
    await expect.poll(() => range()?.checkVisibility()).toBe(true);
    // macOS WebKit uses Option-Tab to traverse controls inside the open picker.
    await userEvent.keyboard(
      navigator.platform.includes("Mac") &&
        navigator.userAgent.includes("AppleWebKit") &&
        !navigator.userAgent.includes("Chrome")
        ? "{Alt>}{Tab}{/Alt}"
        : "{Tab}",
    );
    await expect.poll(() => document.activeElement).toBe(range());
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => details.open).toBe(false);
    await expect.poll(() => surface.matches(":popover-open")).toBe(false);
    await expect.poll(() => document.activeElement).toBe(trigger);
  });

  it("returns focus on trigger close only when the picker owns it", async () => {
    await fixture(["low", "medium", "high"], "medium", true, undefined, false);
    const composer = host!;
    const details = composer.querySelector("details")!;
    const trigger = summary();
    const before = document.createElement("textarea");
    const after = document.createElement("button");
    after.textContent = "Next action";
    composer.prepend(before);
    composer.append(after);
    const preserveFocus = (event: MouseEvent | PointerEvent) =>
      focusComposerFromChrome(event, true, before);
    const lifetime = new AbortController();
    for (const event of ["pointerdown", "mousedown"] as const) {
      composer.addEventListener(event, preserveFocus, { signal: lifetime.signal });
    }
    onTestFinished(() => lifetime.abort());
    const toggle = () => page.elementLocator(trigger).click();
    const tab =
      navigator.platform.includes("Mac") &&
      navigator.userAgent.includes("AppleWebKit") &&
      !navigator.userAgent.includes("Chrome")
        ? "{Alt>}{Tab}{/Alt}"
        : "{Tab}";

    before.focus();
    await toggle();
    await expect.poll(() => details.open).toBe(true);
    await toggle();
    await expect.poll(() => details.open).toBe(false);
    expect(document.activeElement).toBe(before);

    await userEvent.keyboard(tab + "{Enter}");
    const range = () => composer.querySelector<HTMLInputElement>("input[type=range]");
    await expect.poll(() => range()?.checkVisibility()).toBe(true);
    await userEvent.keyboard(tab);
    await expect.poll(() => document.activeElement).toBe(range());
    await toggle();
    await expect.poll(() => details.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard(tab);
    expect(document.activeElement).toBe(after);
  });

  it("keeps inherited speed selectable, accessible, and limited to entitled choices", async () => {
    await speedFixture(speedState(false));
    expect(summary().textContent?.trim()).toBe("High");
    expect(host!.querySelectorAll("[data-chat-speed-option]")).toHaveLength(2);
    const { onFastModeSelect } = await speedFixture(
      speedState("ultrafast", ["priority", "ultrafast"], true, true),
    );
    expect(summary().textContent?.trim()).toBe("High");
    expect(host!.querySelector(".chat-controls__effort-zap")!.checkVisibility()).toBe(true);
    expect(summary().getAttribute("aria-label")).toContain("High · Ultrafast");
    expect(summary().title).toBe("High · Ultrafast");
    expect(
      [...host!.querySelectorAll("[data-chat-speed-option]")].map((option) =>
        option.textContent?.trim(),
      ),
    ).toEqual(["Standard", "Fast", "Ultrafast"]);
    const ultra = speed("ultrafast");
    expect(ultra.getAttribute("aria-checked")).toBe("true");
    for (const value of ["off", "on", "ultrafast"]) {
      expect(speed(value).disabled).toBe(false);
      speed(value).click();
      expect(onFastModeSelect).toHaveBeenLastCalledWith(value, "effort-preview");
    }
    ultra.focus();
    ultra.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(onFastModeSelect).toHaveBeenLastCalledWith("on", "effort-preview");
    await speedFixture(speedState("ultrafast", ["priority", "ultrafast"], false));
    expect(host!.querySelector(".chat-controls__speed-panel")).toBeNull();
    const standardOnly = await speedFixture(speedState("ultrafast", ["default"], false));
    expect(speed("on")).toBeNull();
    expect(speed("off").getAttribute("aria-checked")).toBe("false");
    expect(standardOnly.onFastModeSelect).not.toHaveBeenCalled();
    speed("off").click();
    expect(standardOnly.onFastModeSelect).toHaveBeenCalledWith("off", "effort-preview");
    expect(standardOnly.input.disabled).toBe(false);
    expect(host!.querySelector(".chat-controls__effort-zap")).toBeNull();
    await speedFixture(speedState(true, undefined, false, true));
    expect(host!.querySelector(".chat-controls__speed-panel")).toBeNull();
    expect(summary().getAttribute("data-chat-fast-mode")).toBe("false");
    expect(host!.querySelector(".chat-controls__effort-zap")).toBeNull();
    expect(host!.querySelector(".chat-controls__effort-fast-badge")).toBeNull();
    expect(host!.querySelector(".chat-controls__effort-gauge-needle")).not.toBeNull();
    expect(summary().title).toBe("High");
    await speedFixture(speedState("ultrafast"));
    expect(speed("ultrafast").disabled).toBe(true);
    expect(summary().getAttribute("aria-label")).toContain("Ultrafast");
    expect(speed("ultrafast").getAttribute("aria-checked")).toBe("true");
    expect(speed("off").getAttribute("tabindex")).toBe("0");
    expect(speed("ultrafast").getAttribute("tabindex")).toBe("-1");
  });

  it("leaves a withdrawn speed unselected until the user chooses or access returns", async () => {
    const blocked = speedState("ultrafast", ["default", "priority"]);
    const { onFastModeSelect } = await speedFixture(blocked);
    expect(speed("ultrafast")).toBeNull();
    expect(speed("off").getAttribute("aria-checked")).toBe("false");
    expect(speed("on").getAttribute("aria-checked")).toBe("false");
    expect(summary().getAttribute("data-chat-fast-mode")).toBe("false");
    expect(summary().title).not.toContain("Fast");
    expect(speed("off").tabIndex).toBe(0);
    expect(onFastModeSelect).not.toHaveBeenCalled();
    speed("off").focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(onFastModeSelect).toHaveBeenCalledWith("on", "effort-preview");
    const restored = await speedFixture(speedState("ultrafast", ["priority", "ultrafast"]));
    expect(speed("ultrafast").getAttribute("aria-checked")).toBe("true");
    expect(restored.onFastModeSelect).not.toHaveBeenCalled();
    await speedFixture(blocked);
    expect(speed("ultrafast")).toBeNull();
    expect(speed("on").getAttribute("aria-checked")).toBe("false");
  });

  it("draws the composer lightning inside its own icon box", async () => {
    const composer = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => composer.remove());
    composer.innerHTML = '<div class="agent-chat__input"><div class="agent-chat__composer-footer">';
    host = composer.querySelector<HTMLDivElement>(".agent-chat__composer-footer")!;
    await speedFixture(speedState(true));
    const zap = host.querySelector(".chat-controls__effort-zap")!;
    const glyph = zap.querySelector("svg")!.getBoundingClientRect();
    expect([glyph.width, glyph.height]).toEqual([zap.clientWidth, zap.clientHeight]);
  });

  it("shows the effective level without a default badge", async () => {
    await fixture(["low", "medium", "high"], "high", true);
    expect(summary().textContent?.trim()).toBe("High");
    expect(summary().getAttribute("aria-label")).toBe("Effort: Default (High)");
    expect(host!.querySelector("[data-chat-thinking-preview-committed]")?.textContent?.trim()).toBe(
      "High",
    );
    expect(host!.querySelector(".chat-controls__permission-default-badge")).toBeNull();
  });

  it("previews effort without committing and restores the committed level on cancel or blur", async () => {
    const { input, onThinkingSelect } = await fixture(["low", "max", "ultra"], "max", true);
    for (const resetEvent of ["pointercancel", "blur"]) {
      input.value = "1.72";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      expect(input.value).toBe("1.72");
      expect(input.getAttribute("aria-valuetext")).toBe("Ultra");
      expect(summary().textContent?.trim()).toBe("Max");
      expect(onThinkingSelect).not.toHaveBeenCalled();
      input.dispatchEvent(new Event(resetEvent));
      flush();
      expect(input.value).toBe("1");
      expect(input.getAttribute("aria-valuetext")).toContain("Max");
    }
    input.value = "0.28";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(input.getAttribute("aria-valuetext")).toBe("Low");
    input.dispatchEvent(new Event("change"));
    flush();
    expect(input.value).toBe("0");
    expect(onThinkingSelect).toHaveBeenCalledExactlyOnceWith("low", "effort-preview");
    expect(input.getAttribute("aria-valuetext")).toContain("Max");

    const unanchored = await fixture(["low", "ultra"], "off");
    unanchored.input.dispatchEvent(new PointerEvent("pointerdown"));
    unanchored.input.value = "0.2";
    unanchored.input.dispatchEvent(new Event("input", { bubbles: true }));
    unanchored.input.dispatchEvent(new Event("change"));
    unanchored.input.dispatchEvent(new MouseEvent("click"));
    expect(unanchored.onThinkingSelect).toHaveBeenCalledExactlyOnceWith("low", "effort-preview");
  });
});

it("maps actual supported stops and handles a single available effort", async () => {
  for (const [level, index] of [
    ["low", 0],
    ["medium", 1],
    ["high", 2],
  ] as const) {
    const { input } = await fixture(["low", "medium", "high"], level);
    expect(input.value).toBe(String(index));
    expect(input.getAttribute("aria-valuetext")?.toLowerCase()).toBe(level);
  }
  for (const minimum of ["low", "medium", "high"]) {
    const { input } = await fixture([minimum, "ultra"], minimum);
    expect(input.value).toBe("0");
    expect(input.getAttribute("aria-valuetext")?.toLowerCase()).toBe(minimum);
  }
  const { input } = await fixture(["medium", "ultra"], "ultra");
  expect(input.value).toBe("1");
  expect(input.getAttribute("aria-valuetext")).toBe("Ultra");
  await fixture(["medium"], "medium");
  expect(host!.querySelector("input[type=range]")).toBeNull();
  expect(
    host!.querySelector('[data-chat-thinking-option="medium"]')?.getAttribute("aria-pressed"),
  ).toBe("true");
});

it("plays Ultra feedback only when entering Ultra, including an uncommitted drag", async () => {
  const { input, onThinkingSelect } = await fixture(["low", "high", "ultra"], "ultra");
  const feedback = () => host!.querySelector(".chat-controls__reasoning-glow")!.getAnimations()[0];
  expect(feedback()).toBeUndefined();
  const preview = (value: string) => {
    const currentInput = host!.querySelector<HTMLInputElement>("input[type=range]")!;
    currentInput.value = value;
    currentInput.dispatchEvent(new Event("input", { bubbles: true }));
  };
  preview("1");
  expect(feedback()).toBeUndefined();
  input.dispatchEvent(new PointerEvent("pointermove", { buttons: 1 }));
  preview("2");
  const first = feedback();
  assert.isDefined(first);
  expect(onThinkingSelect).not.toHaveBeenCalled();
  preview("2");
  expect(feedback()).toBe(first);
  first.pause();
  first.currentTime = 150;
  preview("1");
  expect(first.playState).toBe("idle");
  const fading = feedback();
  assert.isDefined(fading);
  expect(fading).not.toBe(first);
  preview("2");
  expect(fading.playState).toBe("idle");
  expect(feedback()).not.toBe(first);
  input.dispatchEvent(new Event("pointercancel"));
  expect(feedback()).toBeUndefined();
  expect(summary().textContent?.trim()).toBe("Ultra");
  await fixture(["low", "medium", "high"], "medium");
  preview("2");
  expect(feedback()).toBeUndefined();
  await emulateOverlayMedia({ reducedMotion: "reduce" });
  onTestFinished(() => emulateOverlayMedia({ reducedMotion: "no-preference" }));
  await expect.poll(() => matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  // WebKit delivers changes to existing MediaQueryLists after the emulation response.
  await expect
    .poll(() => host!.querySelector(".chat-controls__effort-value")!.getAnimations().length)
    .toBe(0);
  await fixture(["low", "high", "ultra"], "high");
  preview("2");
  expect(feedback()).toBeUndefined();
  expect(host!.querySelector(".chat-controls__effort-value")!.getAnimations()).toHaveLength(0);
});

it("lands Persistent with its own impact, settles it on exit, and skips it under reduced motion", async () => {
  await fixture(
    ["low", "high", "ultra", "persistent"].map((id) => ({ id, label: id })),
    "ultra",
  );
  expect(summary().textContent?.trim()).toBe("Ultra");
  const animation = (selector: string) =>
    host!.querySelector(`.chat-controls__reasoning-${selector}`)!.getAnimations()[0];
  const preview = (value: string) => {
    const input = host!.querySelector<HTMLInputElement>("input[type=range]")!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  preview("3");
  expect(host!.querySelector(".chat-controls__effort-value")?.textContent).toContain("Persistent");
  const ring = animation("ring");
  const track = animation("track");
  assert.isDefined(ring);
  assert.isDefined(track);
  expect(animation("glow")?.effect?.getTiming().duration).toBe(820);
  ring.pause();
  ring.currentTime = 60;
  track.pause();
  track.currentTime = 60;
  preview("2");
  expect([ring.playState, track.playState]).toEqual(["idle", "idle"]);
  expect(animation("ring")?.effect?.getTiming().duration).toBe(120);
  expect(animation("track")?.effect?.getTiming().duration).toBe(120);
  expect(animation("glow")?.effect?.getTiming().duration).toBe(900);

  await emulateOverlayMedia({ reducedMotion: "reduce" });
  onTestFinished(() => emulateOverlayMedia({ reducedMotion: "no-preference" }));
  await expect.poll(() => matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  await expect.poll(() => animation("glow")).toBeUndefined();
  preview("3");
  expect([animation("ring"), animation("track"), animation("glow")]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

it("paints the trigger gauge with the peak gradient for Ultra and Persistent", async () => {
  const stroke = () =>
    host!.querySelector(".chat-controls__effort-gauge-progress")!.getAttribute("stroke");
  const levels = ["high", "ultra", "persistent"];
  for (const [level, gradient] of [
    ["high", false],
    ["ultra", true],
    ["persistent", true],
  ] as const) {
    await fixture(levels, level, false, undefined, false);
    expect(stroke()?.startsWith("url(#")).toBe(gradient);
  }
  expect(summary().textContent?.trim()).toBe("Persistent");
});

it.each(["ltr", "rtl"])("aligns effort fill and keyboard steps in %s", async (direction) => {
  const levels = ["low", "high", "ultra"];
  let committed = "high";
  const { input: paintInput } = await fixture(levels, committed);
  host!.dir = direction;
  const fill = host!.querySelector<HTMLElement>(".chat-controls__reasoning-fill")!;
  const bounds = paintInput.getBoundingClientRect();
  paintInput.style.pointerEvents = "none";
  fill.style.pointerEvents = "auto";
  expect(
    [0.25, 0.75].map((position) =>
      fill.contains(
        document.elementFromPoint(bounds.x + bounds.width * position, bounds.y + bounds.height / 2),
      ),
    ),
  ).toEqual(direction === "rtl" ? [false, true] : [true, false]);
  paintInput.style.pointerEvents = "";
  fill.style.pointerEvents = "";
  for (const { key, expected } of [
    { key: direction === "rtl" ? "ArrowLeft" : "ArrowRight", expected: "ultra" },
    { key: direction === "rtl" ? "ArrowRight" : "ArrowLeft", expected: "high" },
    { key: "Home", expected: "low" },
    { key: "End", expected: "ultra" },
  ]) {
    const { input, onThinkingSelect } = await fixture(levels, committed);
    host!.dir = direction;
    input.focus();
    await userEvent.keyboard(`{${key}}`);
    expect(onThinkingSelect).toHaveBeenCalledExactlyOnceWith(expected, "effort-preview");
    expect(input.value).toBe(String(levels.indexOf(expected)));
    committed = expected;
  }
});

it("keeps the Daybreak switch focused and blocks repeat activation while saving", async () => {
  const saving = createDeferred();
  const onSelect = vi.fn(() => saving.promise);
  await fixture(["low", "high"], "low", false, undefined, true, {
    daybreak: resolveDaybreakAccessProgram(["standard", "daybreak_blue"], "standard"),
    sessionKey: "effort-preview",
    disabled: false,
    onSelect,
  });
  const toggle = host!.querySelector<HTMLInputElement>(".chat-controls__access-head input")!;
  try {
    toggle.focus();
    await userEvent.keyboard(" ");
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    expect(toggle.disabled).toBe(false);
    await userEvent.keyboard(" ");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("daybreak_blue", "effort-preview");
  } finally {
    saving.resolve();
  }
  await expect.poll(() => toggle.getAttribute("aria-disabled")).toBeNull();
});
