import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { normalizeThemePalette } from "../../app/theme-palette.ts";
import { i18n } from "../../i18n/index.ts";

it("localizes a palette failure captured before Settings opens", async () => {
  let failure: unknown;
  try {
    normalizeThemePalette("light", {}, undefined);
  } catch (error) {
    failure = error;
  }
  const original = i18n.t.bind(i18n);
  const translate = vi
    .spyOn(i18n, "t")
    .mockImplementation((key, params) =>
      key === "configView.appearance.themeImport.missingToken"
        ? "Localized missing " + params?.token
        : original(key, params),
    );
  onTestFinished(() => translate.mockRestore());
  const { container } = renderAppearance({
    themeCatalog: { themes: [], error: failure instanceof Error ? failure : String(failure) },
  });
  document.body.append(container);
  onTestFinished(() => container.remove());
  await vi.waitFor(() => expect(container.textContent).toContain("Localized missing background"));
});

it("localizes unnamed themes and the system typeface inside the default option", async () => {
  const original = i18n.t.bind(i18n);
  const translate = vi.spyOn(i18n, "t").mockImplementation((key, params) => {
    if (key === "configView.appearance.customTheme") {
      return "Localized unnamed theme";
    }
    if (key === "configView.appearance.fonts.system") {
      return "Localized system font";
    }
    return original(key, params);
  });
  onTestFinished(() => translate.mockRestore());
  const { container } = renderAppearance({
    theme: "custom",
    hasCustomTheme: true,
    customThemeLabel: "",
    fontUi: undefined,
    fontChat: undefined,
  });
  document.body.append(container);
  onTestFinished(() => container.remove());
  await updatePickers(container);
  expect(container.textContent).toContain("Localized unnamed theme");
  const fontRow = settingsRow(container, original("configView.appearance.fonts.ui"));
  await openPicker(required(fontRow, "openclaw-select-picker", HTMLElement) as SelectPicker);
  expect(translate).toHaveBeenCalledWith("configView.appearance.fonts.themeFace", {
    theme: "Localized unnamed theme",
    face: "Localized system font",
  });
});
import type { SelectPicker } from "../../components/select-picker.ts";
import { warmJson5 } from "../../lib/json5-runtime.ts";
import { createFrameClock } from "../../test-helpers/animation-frame-clock.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { updatePickers, openPicker } from "../../test-helpers/select-picker.ts";
import "../../styles.css";
import {
  renderAppearance,
  renderConfigInto,
  requiredConfigElement as required,
} from "./config-view.test-support.tsx";

function settingsRow(container: HTMLElement, title: string) {
  const row = [...container.querySelectorAll<HTMLElement>(".settings-row")].find(
    (candidate) => candidate.querySelector(".settings-row__title")?.textContent?.trim() === title,
  );
  if (!row) {
    throw new Error(`Missing settings row: ${title}`);
  }
  return row;
}

describe("config appearance preferences", () => {
  beforeAll(async () => {
    await warmJson5();
  });

  function normalizedText(container: HTMLElement): string {
    return container.textContent?.replace(/\s+/g, " ").trim() ?? "";
  }

  function findButtonByText(container: HTMLElement, text: string, exact = true): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find((btn) =>
      exact ? btn.textContent?.trim() === text : btn.textContent?.includes(text),
    );
    if (!button) {
      throw new Error(`Expected button with text "${text}"`);
    }
    return button;
  }

  function pickerOption(picker: Element, value: string) {
    return picker.querySelector(`[role="option"][data-value="${value}"]`);
  }

  function pressed(container: HTMLElement, label: string) {
    return findButtonByText(container, label).getAttribute("aria-pressed");
  }

  function mediaDevice(deviceId: string, label: string) {
    return {
      devices: [{ deviceId, label }],
      permissionRequired: false,
      selectedDeviceId: deviceId,
      discovery: null,
      selection: null,
    };
  }

  it("windows the small model picker by available, distinct models", async () => {
    const models = Array.from({ length: 499 }, (_, index) => ({
      id: `m${index}`,
      name: `Model ${index}`,
      provider: "example",
    }));
    const save = vi.fn(async () => true);
    const { container, props } = renderAppearance({
      sessionObserverModels: [
        ...models,
        { id: "example/m0", name: "Duplicate", provider: "example" },
        { id: "offline", name: "Offline", provider: "example", available: false },
      ],
      sessionObserverUtilityModel: "example/saved",
      setSessionObserverUtilityModel: save,
    });
    container.style.height = "100dvh";
    container.style.overflow = "auto";
    await updatePickers(container);
    const row = settingsRow(container, "Small model");
    row.scrollIntoView({ block: "center", behavior: "instant" });
    const picker = await openPicker(required(row, "openclaw-select-picker", HTMLElement));
    const options = () => picker.querySelectorAll<HTMLElement>('[role="option"]');
    await expect.poll(() => options().length).toBe(502);
    expect(options()[0]?.dataset.value).toBe("example/saved");

    renderConfigInto(
      {
        ...props,
        sessionObserverModels: [...models, { id: "last", name: "Last model", provider: "example" }],
      },
      container,
    );
    await expect.poll(() => options()[0]?.getAttribute("aria-setsize")).toBe("503");
    expect(options().length).toBeLessThan(50);
    expect(options()[0]?.dataset.value).toBe("example/saved");
    expect(options()[1]?.textContent?.trim()).toBe("Auto (provider default)");
    expect(options()[2]?.textContent?.trim()).toBe("Disabled");

    const search = required(picker, ".picker-select__search", HTMLInputElement);
    await userEvent.fill(search, "Last model");
    await expect
      .poll(
        () => document.getElementById(search.getAttribute("aria-activedescendant")!)?.dataset.value,
      )
      .toBe("example/last");
    await userEvent.keyboard("{Enter}");
    expect(save).toHaveBeenCalledExactlyOnceWith({ kind: "model", model: "example/last" });
  });

  it("lets config pages grow with their content instead of creating an inner viewport", async () => {
    const { container } = renderAppearance({
      customThemeImportExpanded: true,
    });
    document.body.append(container);

    try {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });

      const content = required(container, ".config-content", HTMLElement);
      expect(content.scrollHeight - content.clientHeight).toBeLessThanOrEqual(1);
    } finally {
      container.remove();
    }
  });

  it("labels a regional system locale", async () => {
    const { container } = renderAppearance({ systemLocale: "pt-BR" });
    await updatePickers(container);
    const select = container.querySelector<SelectPicker>(
      "#settings-language openclaw-select-picker",
    )!;
    await openPicker(select);
    expect(pickerOption(select, "system")?.textContent).toContain(
      "System (Português (Brazilian Portuguese))",
    );
  });

  it("identifies profile-owned typography", async () => {
    const { container } = renderAppearance({ fontUiProvenance: "profile" });
    await updatePickers(container);
    expect(
      required(container, "#settings-appearance-typography", HTMLElement).querySelector(
        ":scope > .settings-section__scope",
      )?.textContent,
    ).toContain("Saved to your profile");
  });

  it.each(["phone", "pad"])("keeps Dashboard text scaling in the iOS %s embed", (formFactor) => {
    Object.assign(window, {
      __OPENCLAW_NATIVE_EMBED__: { platform: "ios", formFactor },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
    });
    const { container, props } = renderAppearance();
    document.body.append(container);
    onTestFinished(() => container.remove());
    const row = settingsRow(container, "Dashboard text size");
    const control = required(
      row,
      '.settings-segmented[aria-label="Dashboard text size"]',
      HTMLElement,
    );
    expect([...control.querySelectorAll("input")].map((input) => input.value)).toEqual([
      "90",
      "100",
      "110",
      "125",
      "140",
    ]);
    required(control, 'input[value="110"]', HTMLInputElement).click();
    expect(props.setTextScale).toHaveBeenCalledWith(110);
    expect(row.querySelector(".settings-row__desc")?.textContent).toContain(
      "Native chat follows iOS Text Size",
    );
  });

  it("keeps the web text size picker functional in the standalone browser", () => {
    const { container, props } = renderAppearance();
    document.body.append(container);
    onTestFinished(() => container.remove());
    const textSizeRow = settingsRow(container, "Text size");
    expect(textSizeRow.querySelector(".settings-row__desc")?.textContent).toBe(
      "Stored in this browser only.",
    );
    expect(textSizeRow.querySelector(".settings-segmented")).not.toBeNull();
    const large = textSizeRow.querySelector<HTMLInputElement>(
      '.settings-segmented__input[value="110"]',
    );
    expect(large).not.toBeNull();
    large?.click();
    expect(props.setTextScale).toHaveBeenCalledWith(110);
  });

  it("uses dark ink on a light custom accent swatch", () => {
    const custom = renderAppearance({
      accent: "#c3cfdb",
      accentProvenance: "device-local",
    });
    expect(
      custom.container
        .querySelector<HTMLElement>(".settings-accent-swatch--custom")
        ?.style.getPropertyValue("--settings-accent-swatch-ink"),
    ).toBe("#000000");
  });

  it("gates empty theme imports and exposes replace and clear actions", () => {
    const onOpenCustomThemeImport = vi.fn();
    const { container, props } = renderAppearance({
      onOpenCustomThemeImport,
    });

    const customButton = findButtonByText(container, "Import");
    const clawPalette = required(
      container,
      ".settings-theme-card--claw .settings-theme-card__palette",
      HTMLElement,
    );

    expect(customButton.hasAttribute("aria-pressed")).toBe(false);

    customButton.click();

    expect(onOpenCustomThemeImport).toHaveBeenCalledTimes(1);
    props.customThemeImportExpanded = true;
    renderConfigInto(props, container);
    const importButton = findButtonByText(container, "Import theme", false);

    expect(importButton.disabled).toBe(true);
    required(container, ".settings-theme-import__input", HTMLInputElement);
    props.hasCustomTheme = true;
    props.customThemeLabel = "Light Green";
    props.customThemeSourceUrl = "https://tweakcn.com/themes/cmlhfpjhw000004l4f4ax3m7z";
    props.customThemeImportUrl = props.customThemeSourceUrl;
    renderConfigInto(props, container);
    const importedButton = findButtonByText(container, "Light Green");
    importedButton.click();
    expect(props.setTheme).toHaveBeenCalledWith("custom");

    findButtonByText(container, "Replace Light Green", false).click();
    findButtonByText(container, "Clear Light Green", false).click();

    expect(props.onImportCustomTheme).toHaveBeenCalledTimes(1);
    expect(props.onClearCustomTheme).toHaveBeenCalledTimes(1);

    const input = container.querySelector(".settings-theme-import__input") as HTMLInputElement;
    input.value = "/r/themes/cmlhfpjhw000004l4f4ax3m7z";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(props.onCustomThemeImportUrlChange).toHaveBeenCalledWith(
      "/r/themes/cmlhfpjhw000004l4f4ax3m7z",
    );
    props.theme = "custom";
    renderConfigInto(props, container);
    expect(pressed(container, "Light Green")).toBe("true");
    expect(pressed(container, "Claw")).toBe("false");
    expect(
      container.querySelector(".settings-theme-card--claw .settings-theme-card__palette"),
    ).toBe(clawPalette);
    expect(customButton.querySelector(".settings-theme-card__palette")).not.toBeNull();
    props.theme = "claw";
    renderConfigInto(props, container);
    expect(customButton.querySelector(".settings-theme-card__icon")).not.toBeNull();
  });

  it("focuses its own importer through unrelated updates and retires pending focus on disposal", () => {
    const otherInput = document.createElement("input");
    otherInput.setAttribute("data-custom-theme-import-input", "");
    document.body.append(otherInput);
    const { container, props } = renderAppearance({ customThemeImportUrl: "amethyst-haze" });
    document.body.append(container);
    props.onOpenCustomThemeImport = () => {
      props.customThemeImportExpanded = true;
      renderConfigInto(props, container);
    };
    renderConfigInto(props, container);
    const framesClock = createFrameClock();
    const frames = framesClock.frames;

    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation(framesClock.request);
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      framesClock.cancel(id);
    });
    onTestFinished(() => {
      cleanupSolid();
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
      otherInput.remove();
      container.remove();
    });

    findButtonByText(container, "Import").click();
    renderConfigInto(props, container);
    props.textScale = 110;
    renderConfigInto(props, container);
    const input = required(container, ".settings-theme-import__input", HTMLInputElement);
    framesClock.flush(0);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("amethyst-haze".length);

    findButtonByText(container, "Import").click();
    renderConfigInto(props, container);
    expect(frames.size).toBe(1);
    cleanupSolid();
    expect(frames.size).toBe(0);
  });

  it.each(["iPhone", "Windows"])("keeps authored defaults editable on %s", (userAgent) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const { container, props } = renderAppearance({
      theme: "claw",
      themeOverridden: true,
      themeProvenance: "synced",
      themeMode: "system",
      themeModeOverridden: true,
      themeModeProvenance: "synced",
      chatSendShortcut: "enter",
      chatSendShortcutOverridden: true,
      chatSendShortcutProvenance: "synced",
    });
    document.body.append(container);
    onTestFinished(() => container.remove());
    const themeSection = required(container, "#settings-appearance-theme", HTMLElement);
    const shortcutRow = settingsRow(container, "Send shortcut");

    expect(normalizedText(container)).not.toContain("Default:");
    expect(shortcutRow.textContent).toContain(
      "Desktop only. On mobile, Enter adds a new line; use the Send button to send.",
    );
    const enter = required(shortcutRow, 'input[value="enter"]', HTMLInputElement);
    const modifier = required(shortcutRow, 'input[value="modifier-enter"]', HTMLInputElement);
    expect(enter.checked).toBe(true);
    expect(modifier.disabled).toBe(false);
    expect(props.onAppearanceChange).not.toHaveBeenCalled();
    modifier.click();
    expect(props.onAppearanceChange).toHaveBeenCalledExactlyOnceWith({
      chatSendShortcut: "modifier-enter",
    });
    findButtonByText(themeSection, "Claw").click();
    themeSection
      .querySelector<HTMLInputElement>('.settings-segmented__input[value="system"]')
      ?.click();

    expect(props.setTheme).toHaveBeenCalledWith("claw");
    expect(props.setThemeMode).toHaveBeenCalledWith("system");
  });

  it("states the browser-local locale once for the group", async () => {
    const { container } = renderAppearance({
      localeOverride: "fr",
      localeOverridden: true,
      localeProvenance: "device-local",
      localeResetValue: "de",
    });
    await updatePickers(container);
    const languageRow = required(container, "#settings-language .settings-row", HTMLElement);

    const scope = required(
      container,
      "#settings-appearance-typography > .settings-section__scope",
      HTMLElement,
    );
    expect(scope.textContent).toBe("Stored in this browser only.");
    await openPicker(languageRow.querySelector("openclaw-select-picker")!);
    expect(pickerOption(languageRow, "fr")?.getAttribute("aria-selected")).toBe("true");
  });

  it("shows pending synced preferences without claiming they already synced", () => {
    const { container } = renderAppearance({
      theme: "claw",
      themeOverridden: false,
      themeProvenance: "pending",
      chatFollowUpMode: "queue",
      chatFollowUpModeOverridden: true,
      chatFollowUpModeProvenance: "pending",
    });
    const themeSection = required(container, "#settings-appearance-theme", HTMLElement);
    const themeDescription = required(
      themeSection,
      ":scope > .settings-section__scope",
      HTMLElement,
    );
    const followUpRow = settingsRow(container, "Follow-ups while the agent is working");

    expect(themeDescription.textContent).toContain("Waiting to sync.");
    expect(themeDescription.textContent).not.toContain("Synced across your devices");
    expect(followUpRow?.textContent).toContain("Waiting to sync.");
    expect(followUpRow?.textContent).not.toContain("Synced across your devices");
  });

  it("names the chat preference selects for assistive tech", () => {
    const onMicrophoneRefresh = vi.fn();
    const onCameraRefresh = vi.fn();
    const { container } = renderAppearance({
      microphone: mediaDevice("mic-1", "Desk Mic"),
      onMicrophoneSelect: vi.fn(),
      onMicrophoneRefresh,
      camera: mediaDevice("camera-1", "Desk Camera"),
      onCameraSelect: vi.fn().mockResolvedValue(undefined),
      onCameraRefresh,
    });

    const shortcutGroup = required(
      settingsRow(container, "Send shortcut"),
      '[role="radiogroup"]',
      HTMLElement,
    );
    expect(shortcutGroup.getAttribute("aria-label")).toBe("Send shortcut");
    const followUpSelect = required(container, "[data-settings-follow-up-mode]", HTMLSelectElement);
    expect(followUpSelect.getAttribute("aria-label")).toBe("Follow-ups while the agent is working");
    expect(followUpSelect.value).toBe("server");
    expect(container.textContent).not.toContain("Using server default");
    expect(followUpSelect.selectedOptions[0]?.textContent?.trim()).toBe("Server default (steer)");
    const microphoneSelect = required(container, "[data-settings-microphone]", HTMLSelectElement);
    expect(microphoneSelect.getAttribute("aria-label")).toBe("Microphone input");
    expect(microphoneSelect.classList.contains("settings-select--media-device")).toBe(true);
    const cameraSelect = required(container, "[data-settings-camera]", HTMLSelectElement);
    expect(cameraSelect.getAttribute("aria-label")).toBe("Camera");
    expect(cameraSelect.classList.contains("settings-select--media-device")).toBe(true);
    expect(Array.from(cameraSelect.options, (option) => option.textContent?.trim())).toEqual([
      "System default",
      "Desk Camera",
    ]);
    for (const select of [microphoneSelect, cameraSelect]) {
      expect(select.closest(".settings-row")?.querySelector("button")).toBeNull();
    }
    expect(container.textContent).not.toContain("Hold the mic button to dictate");

    microphoneSelect.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    cameraSelect.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    expect(onMicrophoneRefresh).not.toHaveBeenCalled();
    expect(onCameraRefresh).not.toHaveBeenCalled();
  });

  it.each([
    {
      device: "microphone",
      loading: false,
      devices: [{ deviceId: "anonymous", label: "Microphone 1" }],
      key: null,
    },
    { device: "microphone", loading: false, devices: [], key: "ArrowDown" },
    { device: "camera", loading: true, devices: [], key: null },
  ] as const)(
    "requests $device access once for $key while loading=$loading",
    ({ device, loading, devices, key }) => {
      const onRefresh = vi.fn();
      const state = {
        devices: [...devices],
        discovery: loading ? new Promise<string | null>(() => {}) : null,
        permissionRequired: true,
        selectedDeviceId: "",
        selection: null,
      };
      const { container } = renderAppearance(
        device === "camera"
          ? {
              camera: state,
              onCameraSelect: vi.fn().mockResolvedValue(undefined),
              onCameraRefresh: onRefresh,
            }
          : { microphone: state, onMicrophoneSelect: vi.fn(), onMicrophoneRefresh: onRefresh },
      );
      const select = required(container, `[data-settings-${device}]`, HTMLSelectElement);
      select.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 2 }));
      expect(onRefresh).not.toHaveBeenCalled();
      select.dispatchEvent(
        key
          ? new KeyboardEvent("keydown", { key, bubbles: true })
          : new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
      expect(onRefresh).toHaveBeenCalledOnce();
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "F4", bubbles: true }));
      expect(onRefresh).toHaveBeenCalledOnce();
    },
  );

  it("previews lobster sounds only when the user enables them", () => {
    const param = () => ({
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    });
    const audioContextCtor = vi.fn(function MockAudioContext() {
      return {
        state: "running",
        currentTime: 0,
        destination: {},
        resume: vi.fn(),
        close: vi.fn(() => Promise.resolve()),
        createOscillator: vi.fn(() => ({
          type: "sine",
          frequency: param(),
          connect: (node: unknown) => node,
          start: vi.fn(),
          stop: vi.fn(),
        })),
        createGain: vi.fn(() => ({ gain: param(), connect: vi.fn() })),
      };
    });
    vi.stubGlobal("AudioContext", audioContextCtor);

    const soundSwitch = (container: HTMLElement) =>
      required(
        settingsRow(container, "Lobster sounds"),
        ".settings-toggle__input",
        HTMLInputElement,
      );

    const { container, props } = renderAppearance();
    document.body.append(container);
    onTestFinished(() => container.remove());
    const disabledSwitch = soundSwitch(container);

    expect(audioContextCtor).not.toHaveBeenCalled();
    disabledSwitch.click();
    expect(audioContextCtor).toHaveBeenCalledTimes(1);
    expect(props.onAppearanceChange).toHaveBeenCalledWith({ lobsterPetSounds: true });

    props.lobsterPetSounds = true;
    renderConfigInto(props, container);
    const enabledSwitch = soundSwitch(container);

    const noOpKey = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      composed: true,
    });
    enabledSwitch.dispatchEvent(noOpKey);
    expect(audioContextCtor).toHaveBeenCalledTimes(1);

    enabledSwitch.click();
    expect(audioContextCtor).toHaveBeenCalledTimes(1);
    expect(props.onAppearanceChange).toHaveBeenLastCalledWith({ lobsterPetSounds: false });
  });

  it("opens the full Lobsterdex from its own row", () => {
    const onOpenLobsterdex = vi.fn();
    const { container } = renderAppearance({
      lobsterdexHref: "/settings/lobsterdex",
      onOpenLobsterdex,
    });
    document.body.append(container);
    onTestFinished(() => container.remove());

    const openLink = required(container, "a.lobsterdex__open", HTMLAnchorElement);
    expect(openLink.getAttribute("href")).toBe("/settings/lobsterdex");
    expect(openLink.textContent).toContain("visited");
    openLink.addEventListener("click", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
    openLink.click();
    expect(onOpenLobsterdex).not.toHaveBeenCalled();

    openLink.click();
    expect(onOpenLobsterdex).toHaveBeenCalledOnce();
  });
});
