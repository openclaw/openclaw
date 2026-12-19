import { hexToOklch, prepareThemeLinks } from "../lib/chat/participant-colors.ts";
import { resolveThemeColor, resolveThemeColors } from "../lib/theme-color.ts";
import { controlUiAccentFocus, controlUiAccentStates } from "./accent-contrast.ts";

const ACCENT_CSS_VARIABLES = [
  "--ring",
  "--accent",
  "--accent-foreground",
  "--accent-hover",
  "--accent-active",
  "--accent-muted",
  "--accent-subtle",
  "--accent-glow",
  "--primary",
  "--primary-hover",
  "--primary-active",
  "--primary-foreground",
  "--chat-send-foreground",
  "--chat-send-bg",
  "--sidebar-rail-action-foreground",
  "--sidebar-rail-action-bg",
  "--sidebar-rail-action-hover-bg",
  "--sidebar-rail-action-active-bg",
  "--chat-send-hover-bg",
  "--chat-send-active-bg",
  "--focus",
  "--focus-ring",
  "--focus-glow",
] as const;

const LINK_SURFACES = [
  "--bg",
  "--bg-muted",
  "--bg-elevated",
  "--card",
  "--panel",
  "--popover",
] as const;
const LINK_OVERLAYS = [
  "--inline-code-bg",
  "--accent-subtle",
  "--person-reference-bg",
  "--person-reference-hover-bg",
] as const;

let themeLinksKey = "";
let themeLinksValue: ReturnType<typeof prepareThemeLinks> | undefined;

export function clearControlUiThemeColors(): void {
  const root = document.documentElement;
  for (const property of [...ACCENT_CSS_VARIABLES, "--link", "--link-on-tint"]) {
    root.style.removeProperty(property);
  }
}

export function applyControlUiThemeAccent(accent?: string): string | null {
  const root = document.documentElement;
  const hex = accent?.trim().replace(/^#/, "");
  const color = hex && /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toLowerCase()}` : null;
  for (const property of ACCENT_CSS_VARIABLES) {
    root.style.removeProperty(property);
  }
  if (color) {
    for (const property of ["--accent", "--accent-muted", "--primary"]) {
      root.style.setProperty(property, color);
    }
  }
  const computed = getComputedStyle(root);
  const accentColor = color ?? resolveThemeColor(computed, "--accent");
  if (!/^#[0-9a-f]{6}$/i.test(accentColor)) {
    return color;
  }
  const focusSurfaces: string[] = [];
  const actionInk = {
    "chat-send": resolveThemeColor(computed, "--chat-send-foreground"),
    "sidebar-rail-action": resolveThemeColor(computed, "--accent-foreground"),
  };
  for (const family of ["accent", "primary", "chat-send", "sidebar-rail-action"] as const) {
    const iconAction = family === "chat-send" || family === "sidebar-rail-action";
    const source =
      family === "chat-send" ? "primary" : family === "sidebar-rail-action" ? "accent" : family;
    const background = color ?? resolveThemeColor(computed, "--" + source);
    const hoverProperty = "--" + family + (iconAction ? "-hover-bg" : "-hover");
    const hover = color ? undefined : resolveThemeColor(computed, hoverProperty) || undefined;
    const foreground = iconAction
      ? actionInk[family] || undefined
      : color
        ? undefined
        : resolveThemeColor(computed, "--" + family + "-foreground") || undefined;
    const states = controlUiAccentStates(
      background,
      hover,
      foreground,
      color && iconAction ? 3 : undefined,
    );
    for (const [state, pair] of Object.entries(states)) {
      focusSurfaces.push(pair.background);
      if (iconAction) {
        if (color || state !== "normal") {
          const suffix = state === "normal" ? "-bg" : "-" + state + "-bg";
          root.style.setProperty("--" + family + suffix, pair.background);
        }
      } else if (color || state !== "normal") {
        const suffix = state === "normal" ? "" : "-" + state;
        root.style.setProperty("--" + family + suffix, pair.background);
      }
      if (color && state === "normal") {
        root.style.setProperty("--" + family + "-foreground", pair.foreground);
      }
    }
  }
  const surfaces = [
    ...focusSurfaces,
    ...LINK_SURFACES.map((surface) => resolveThemeColor(computed, surface)).filter((surface) =>
      /^#[0-9a-f]{6}$/i.test(surface),
    ),
  ];
  root.style.setProperty("--ring", controlUiAccentFocus(accentColor, surfaces));
  const mix = (variable: string, amount: number) =>
    "color-mix(in srgb, var(" + variable + ") " + amount + "%, transparent)";
  if (color) {
    root.style.setProperty("--accent-subtle", mix("--accent", 16));
    root.style.setProperty("--accent-glow", mix("--accent", 30));
  }
  root.style.setProperty("--focus", mix("--ring", 22));
  root.style.setProperty("--focus-ring", "0 0 0 2px var(--bg), 0 0 0 3px var(--ring)");
  root.style.setProperty(
    "--focus-glow",
    "0 0 0 2px var(--bg), 0 0 0 3px var(--ring), 0 0 16px var(--accent-glow)",
  );
  return color;
}

export function syncControlUiThemeLinks() {
  const root = document.documentElement;
  root.style.removeProperty("--link");
  root.style.removeProperty("--link-on-tint");
  const computedStyle = getComputedStyle(root);
  const canvas = resolveThemeColor(computedStyle, "--bg-content");
  const accent = resolveThemeColor(computedStyle, "--accent");
  const mode = root.dataset.themeMode === "light" ? "light" : "dark";
  const viewerTone =
    mode === "dark" && ["dark", "beacon", "rose", "miami"].includes(root.dataset.theme ?? "")
      ? { l: 0.34, c: 0.07 }
      : undefined;
  const nextParticipantKey = JSON.stringify([canvas, accent, mode, viewerTone]);
  const participantColors =
    /^#[\da-f]{6}$/iu.test(canvas) && /^#[\da-f]{6}$/iu.test(accent)
      ? ({ mode, background: hexToOklch(canvas), accent: hexToOklch(accent), viewerTone } as const)
      : undefined;
  if (participantColors) {
    const custom =
      root.style.getPropertyValue("--accent") !== "" ||
      root.dataset.theme === "custom" ||
      root.dataset.theme === "custom-light";
    if (custom) {
      const values = (properties: readonly string[]) =>
        properties
          .map((property) => computedStyle.getPropertyValue(property).trim())
          .filter(Boolean);
      const surfaces = values(LINK_SURFACES);
      const overlays = values(LINK_OVERLAYS);
      const nextLinksKey = JSON.stringify([nextParticipantKey, surfaces, overlays]);
      if (nextLinksKey !== themeLinksKey) {
        const colors = resolveThemeColors([...surfaces, ...overlays]);
        themeLinksValue = undefined;
        if (colors) {
          themeLinksValue = prepareThemeLinks(
            participantColors,
            colors.slice(0, surfaces.length),
            colors.slice(surfaces.length),
          );
          themeLinksKey = nextLinksKey;
        }
      }
      if (themeLinksValue) {
        root.style.setProperty("--link", themeLinksValue.normal);
        root.style.setProperty("--link-on-tint", themeLinksValue.tint);
      }
    } else {
      themeLinksKey = "";
      themeLinksValue = undefined;
    }
  }
  return { computedStyle, canvas, nextParticipantKey, participantColors };
}
