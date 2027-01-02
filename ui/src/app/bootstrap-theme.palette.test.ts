/* @vitest-environment jsdom */

import { createEffect, createRoot, flush } from "@solidjs/signals";
import { beforeEach, expect, it, vi, type Mock } from "vitest";
import { collectMcpAppStyleVariables } from "../components/mcp-app-theme.ts";
import { projectTheme } from "../lib/reactive/theme.ts";
import { createApplicationTheme } from "./bootstrap-theme.ts";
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

it("matches the iOS theme and fonts while keeping native mode and Claw defaults", ({
  onTestFinished,
}) => {
  theme.dispose();
  const root = document.documentElement;
  const previousHost = Object.getOwnPropertyDescriptor(window, "__OPENCLAW_NATIVE_EMBED__");
  Object.defineProperty(window, "__OPENCLAW_NATIVE_EMBED__", {
    configurable: true,
    value: { platform: "ios", formFactor: "phone" },
  });
  root.classList.add("openclaw-native-ios");
  vi.spyOn(window, "matchMedia").mockReturnValue({
    matches: true,
    media: "(prefers-color-scheme: light)",
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  });
  saveSettings({
    ...loadSettings(),
    theme: "claw",
    themeMode: "dark",
    fontUi: undefined,
    fontChat: undefined,
  });
  const { gateway } = createGatewayStoreTestStore({ settings: loadSettings() });
  theme = createApplicationTheme(loadSettings(), gateway);
  onTestFinished(() => {
    gateway.stop();
    root.classList.remove("openclaw-native-ios");
    if (previousHost) {
      Object.defineProperty(window, "__OPENCLAW_NATIVE_EMBED__", previousHost);
    } else {
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
    }
  });
  document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
  expect(root.dataset.theme).toBe("light");
  expect(root.style.getPropertyValue("--font-body")).toContain("-apple-system");
  expect(theme.settings.themeMode).toBe("dark");

  patchSettings({ theme: "phosphor" });
  document.getElementById("openclaw-theme-palette-phosphor")!.dispatchEvent(new Event("load"));
  expect(theme.appliedPalette).toMatchObject({ theme: "phosphor", resolvedMode: "light" });
  expect(root.dataset.theme).toBe("phosphor-light");
  expect(document.getElementById("openclaw-typeface-jetbrains-mono")).not.toBeNull();
  expect(root.style.getPropertyValue("--font-body")).toBe("");

  patchSettings({ theme: "claw", fontUi: "lora" });
  document.getElementById("openclaw-theme-palette-native-ios")!.dispatchEvent(new Event("load"));
  expect(root.dataset.theme).toBe("light");
  expect(root.style.getPropertyValue("--font-body")).toContain("Lora");
  expect(theme.settings.themeMode).toBe("dark");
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

it("waits for changed theme typefaces and keeps branding aligned until commit", async () => {
  let resolveFont!: () => void;
  const load = vi.fn(
    () =>
      new Promise<FontFace[]>((resolve) => {
        resolveFont = () => resolve([]);
      }),
  );
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { check: () => false, load },
  });
  try {
    patchSettings({ themeMode: "dark" });
    expect(document.documentElement.dataset.themeMode).toBe("dark");
    expect(load).not.toHaveBeenCalled();

    patchSettings({ theme: "crt", themeMode: "dark" });
    const palette = document.getElementById("openclaw-theme-palette-crt")!;
    const fontLink = document.getElementById("openclaw-typeface-jetbrains-mono")!;
    palette.dispatchEvent(new Event("load"));
    expect(document.documentElement.dataset.themeId).toBe("claw");
    expect(theme.branding.mascot).toBe("claw");
    fontLink.dispatchEvent(new Event("load"));
    expect(load).toHaveBeenCalledWith('400 16px "JetBrains Mono"', "OpenClaw");
    resolveFont();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.dataset.themeId).toBe("crt");
    expect(theme.branding.mascot).toBe("none");
  } finally {
    Reflect.deleteProperty(document, "fonts");
  }
});
