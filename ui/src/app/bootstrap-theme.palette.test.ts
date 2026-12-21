/* @vitest-environment jsdom */

import { createEffect, createRoot, flush } from "@solidjs/signals";
import { beforeEach, expect, it, vi, type Mock } from "vitest";
import { collectMcpAppStyleVariables } from "../components/mcp-app-theme.ts";
import { projectTheme } from "../lib/reactive/theme.ts";
import { createApplicationTheme } from "./bootstrap-theme.ts";
import { applyControlUiAccent } from "./control-ui-presentation.ts";
import { createGatewayStoreTestStore } from "./gateway-store.test-support.ts";
import { loadSettings, patchSettings, saveSettings } from "./settings.ts";

const disposals: Array<() => void> = [];
let theme: ReturnType<typeof createApplicationTheme>;
let snapshots: Mock<() => (string | undefined)[]>;
beforeEach(({ onTestFinished }) => {
  const existingFontLinks = new Set(document.querySelectorAll('link[id^="openclaw-typeface-"]'));
  const previous = loadSettings();
  saveSettings({ ...previous, theme: "claw", themeMode: "light" });
  const { gateway } = createGatewayStoreTestStore({ settings: loadSettings() });
  theme = createApplicationTheme(loadSettings(), gateway);
  snapshots = vi.fn(() => [
    theme.settings.theme,
    document.documentElement.dataset.themeMode,
    collectMcpAppStyleVariables()["--color-background-primary"],
  ]);
  theme.subscribe(snapshots);
  onTestFinished(() => {
    for (const dispose of disposals.splice(0).toReversed()) {
      dispose();
    }
    theme.dispose();
    gateway.stop();
    saveSettings(previous);
    document.querySelectorAll('[id^="openclaw-theme-palette-"]').forEach((link) => link.remove());
    document.documentElement.removeAttribute("style");
    vi.restoreAllMocks();
    for (const link of document.querySelectorAll('link[id^="openclaw-typeface-"]')) {
      if (!existingFontLinks.has(link)) {
        link.remove();
      }
    }
  });
});

const pendingPalette = () => document.getElementById("openclaw-theme-palette-tide")!;

it("keeps native palette authoritative across web edits, Gateway branding, and native updates", () => {
  theme.dispose();
  const { gateway } = createGatewayStoreTestStore({ settings: loadSettings() });
  const host = { platform: "ios", formFactor: "phone" };
  const appearance = {
    theme: "tide",
    themeMode: "dark",
    variables: {
      "--bg": "#10151bff",
      "--primary": "#5ab6d8ff",
      "--accent": "#5ab6d8ff",
      "--accent-foreground": "#0b1116ff",
      "--primary-foreground": "#0b1116ff",
      "--chat-send-foreground": "#0b1116ff",
      "--text": "#c9d2daff",
    },
  };
  vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", host);
  const claw = document.head.appendChild(document.createElement("style"));
  claw.textContent = ":root { --accent: #ff6b66; --primary: #ff6b66; }";
  document.documentElement.classList.add("openclaw-native-ios");
  const applyHostVariables = () => {
    for (const [name, value] of Object.entries(appearance.variables)) {
      document.documentElement.style.setProperty(name, value);
    }
  };
  try {
    theme = createApplicationTheme(loadSettings(), gateway);
    document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
    const style = document.documentElement.style;
    const clawHover = style.getPropertyValue("--chat-send-hover-bg");
    const clawActive = style.getPropertyValue("--sidebar-rail-action-active-bg");
    vi.stubGlobal("__OPENCLAW_NATIVE_APPEARANCE__", appearance);
    applyHostVariables();
    window.dispatchEvent(new Event("openclaw:native-appearance-changed"));
    document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
    expect(style.getPropertyValue("--chat-send-hover-bg")).not.toBe(clawHover);
    expect(style.getPropertyValue("--sidebar-rail-action-active-bg")).not.toBe(clawActive);
    expect(style.getPropertyValue("--chat-send-hover-bg")).toMatch(/^#[a-f0-9]{6}$/i);
    expect(style.getPropertyValue("--sidebar-rail-action-active-bg")).toMatch(/^#[a-f0-9]{6}$/i);
    expect(document.documentElement.dataset.theme).toBe("tide");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#5ab6d8ff");
    patchSettings({ theme: "rose", themeMode: "light", accent: "#abcdef" });
    applyControlUiAccent("#ffffff");
    expect(theme.settings.theme).toBe("rose");
    expect(document.documentElement.dataset.theme).toBe("tide");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#5ab6d8ff");
    appearance.theme = "beacon";
    appearance.variables["--primary"] = "#ffc233";
    applyHostVariables();
    window.dispatchEvent(new Event("openclaw:native-appearance-changed"));
    document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
    expect(document.documentElement.dataset.theme).toBe("beacon");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#ffc233");
    appearance.theme = "tide";
    appearance.themeMode = "light";
    Object.assign(appearance.variables, {
      "--bg": "#f7f9fb",
      "--accent": "#ffc233",
      "--ring": "#000000",
    });
    applyHostVariables();
    window.dispatchEvent(new Event("openclaw:native-appearance-changed"));
    document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe("#ffc233");
    expect(document.documentElement.style.getPropertyValue("--ring")).toBe("#000000");
  } finally {
    claw.remove();
    theme.dispose();
    gateway.stop();
    document.documentElement.classList.remove("openclaw-native-ios");
    vi.unstubAllGlobals();
  }
});

it("publishes authored selection without reapplying the previous document appearance", () => {
  const root = document.documentElement;
  const mutations = new MutationObserver(() => {});
  mutations.observe(root, { attributes: true });
  const palette = theme.appliedPalette;
  try {
    theme.recordServerSelection("claw", theme.settings.gatewayUrl);
    expect(snapshots).toHaveBeenCalledOnce();
    expect(mutations.takeRecords()).toEqual([]);
    expect(theme.appliedPalette).toBe(palette);
    patchSettings({ themeMode: "dark" });
    expect(root.dataset.themeMode).toBe("dark");
    expect(
      mutations.takeRecords().filter((record) => record.attributeName === "data-theme-mode"),
    ).toHaveLength(1);
  } finally {
    mutations.disconnect();
  }
});

function observe(read: () => string | undefined) {
  const values: string[] = [];
  createEffect(read, (value) => void values.push(value ?? "none"));
  return values;
}

it("projects immediate preferences separately from the applied palette", () => {
  const projection = projectTheme(theme);
  const { preferences, palettes, dispose } = createRoot((stop) => ({
    preferences: observe(() => projection.preferences.read().theme),
    palettes: observe(() => projection.appliedPalette.read()?.theme),
    dispose: stop,
  }));
  disposals.push(dispose, projection.dispose);
  flush();
  patchSettings({ theme: "tide", themeMode: "dark" });
  flush();
  expect([preferences, palettes]).toEqual([["claw", "tide"], ["claw"]]);
  pendingPalette().dispatchEvent(new Event("load"));
  flush();
  expect([preferences, palettes]).toEqual([
    ["claw", "tide"],
    ["claw", "tide"],
  ]);
  projection.dispose();
  patchSettings({ theme: "claw" });
  flush();
  expect(palettes).toEqual(["claw", "tide"]);
});

it.each(["synchronous", "load", "error"])("publishes %s without rebranding", (event) => {
  const mascot = document.documentElement.dataset.themeMascot;
  document.documentElement.style.setProperty("--card", "#ffffff");
  patchSettings({ theme: event === "synchronous" ? "claw" : "tide", themeMode: "dark" });
  expect(snapshots).toHaveBeenCalledOnce();
  if (event === "synchronous") {
    expect(snapshots).toHaveLastReturnedWith(["claw", "dark", "#ffffff"]);
    return;
  }
  expect(snapshots).toHaveNthReturnedWith(1, ["tide", "light", "#ffffff"]);
  document.documentElement.style.setProperty("--card", "#16202b");
  if (event === "error") {
    vi.spyOn(console, "error").mockImplementation(() => {});
  }
  pendingPalette().dispatchEvent(new Event(event));
  expect(document.documentElement.dataset.themeMascot).toBe(mascot);
  expect(snapshots).toHaveBeenCalledTimes(2);
  expect(snapshots).toHaveNthReturnedWith(2, ["tide", "dark", "#16202b"]);
});

it.each(["superseded", "disposed"])("ignores a %s palette completion", (state) => {
  patchSettings({ theme: "tide", themeMode: "dark" });
  const link = pendingPalette();
  if (state === "disposed") {
    theme.dispose();
  } else {
    patchSettings({ theme: "claw", themeMode: "light" });
  }
  snapshots.mockClear();
  link.dispatchEvent(new Event("load"));
  expect(snapshots).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.themeMode).toBe("light");
});

it.each([
  ["Board", false],
  ["Board", true],
  ["readiness", false],
  ["readiness", true],
] as const)(
  "publishes %s without reapplying or retiring the palette (pending: %s)",
  (source, pending) => {
    if (pending) {
      patchSettings({ theme: "tide", themeMode: "dark" });
    }
    snapshots.mockClear();
    const palette = theme.appliedPalette;
    const rootWrites = vi.spyOn(document.documentElement, "setAttribute");
    const styleWrites = vi.spyOn(document.documentElement.style, "setProperty");
    if (source === "Board") {
      patchSettings({ boardSessionViews: { example: { activeTabId: "reports" } } });
      expect(theme.settings.boardSessionViews?.example?.activeTabId).toBe("reports");
    } else {
      theme.refresh({ notify: true });
    }
    expect(snapshots).toHaveBeenCalledOnce();
    expect(theme.appliedPalette).toBe(palette);
    expect(rootWrites).not.toHaveBeenCalled();
    expect(styleWrites).not.toHaveBeenCalled();
    if (pending) {
      pendingPalette().dispatchEvent(new Event("load"));
      expect(theme.appliedPalette?.theme).toBe("tide");
      expect(document.documentElement.dataset.themeMode).toBe("dark");
      expect(snapshots).toHaveBeenCalledTimes(2);
    }
  },
);
