#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_THEME_IDS } from "../packages/gateway-protocol/src/theme-ids.ts";
import { THEME_TYPEFACES } from "../ui/src/app/theme-typefaces.ts";
import {
  readThemeBlocks,
  resolveColor,
  resolveOpaqueColor,
  resolveThemes,
  type RGB,
  type TokenMap,
} from "./lib/control-ui-theme-tokens.ts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";

const args = new Set(process.argv.slice(2));
const checkOnly = args.has("--check");
if (checkOnly && args.has("--write")) {
  console.error("Use either --check or --write, not both.");
  process.exit(1);
}

const repoRoot = resolveRepoRoot(import.meta.url);
const outputPath = path.join(
  repoRoot,
  "apps",
  "shared",
  "OpenClawKit",
  "Sources",
  "OpenClawKit",
  "OpenClawThemePalettes.generated.swift",
);
const themes = resolveThemes(readThemeBlocks(path.join(repoRoot, "ui", "src", "styles")));

const ROLES = [
  ["canvas", "--bg-content"],
  ["sidebarSurface", "--bg"],
  ["raisedSurface", "--bg-elevated"],
  ["mutedSurface", "--bg-muted"],
  ["selection", "--bg-hover"],
  ["border", "--border"],
  ["strongText", "--text-strong"],
  ["text", "--text"],
  ["secondaryText", "--muted"],
  ["tertiaryText", "--text-tertiary"],
  ["accent", "--accent"],
  ["accentFill", "--chat-send-bg"],
  ["accentFillForeground", "--chat-send-foreground"],
  ["switchOn", "--primary"],
] as const;

function hex(rgb: RGB): string {
  return `0x${rgb
    .map((channel) =>
      Math.round(Math.min(255, Math.max(0, channel)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")
    .toUpperCase()}`;
}

function resolveRole(tokens: TokenMap, token: string, canvas: RGB): RGB {
  const { rgb, alpha } = resolveColor(`var(${token})`, tokens);
  const over = (index: 0 | 1 | 2) => rgb[index] * alpha + canvas[index] * (1 - alpha);
  return [over(0), over(1), over(2)];
}

function renderColors(name: string): string {
  const tokens = themes.get(name);
  if (!tokens) {
    throw new Error(`missing resolved Control UI theme ${name}`);
  }
  const canvas = resolveOpaqueColor("var(--bg-content)", tokens);
  const fields = ROLES.map(
    ([role, token]) => `                ${role}: ${hex(resolveRole(tokens, token, canvas))}`,
  );
  return `OpenClawThemeColors(\n${fields.join(",\n")})`;
}

function cssFamily(theme: string): string {
  return theme === "claw" ? "" : theme === "knot" ? "openknot" : theme;
}

const entries = BUILTIN_THEME_IDS.map((theme) => {
  const family = cssFamily(theme);
  const dark = family || "dark";
  const light = family ? `${family}-light` : "light";
  return `        "${theme}": OpenClawThemePalette(
            light: ${renderColors(light)},
            dark: ${renderColors(dark)}),`;
});

const swiftTypeface = (id: string) =>
  `.${id.replace(/-(\w)/gu, (_, letter: string) => letter.toUpperCase())}`;
const typefaces = BUILTIN_THEME_IDS.map((theme) => {
  const { ui, chat } = THEME_TYPEFACES[theme];
  return `        "${theme}": (ui: ${swiftTypeface(ui)}, chat: ${swiftTypeface(chat)}),`;
});

const generated = `// Generated file. Do not edit directly.
// Source: ui/src/styles/base.css, ui/public/themes/*.css and ui/src/app/theme-typefaces.ts
// Regenerate: pnpm gen:ios-theme-palettes:swift

extension OpenClawThemePalette {
    /// Control UI built-in palettes resolved to opaque sRGB; translucent tokens are composited over the canvas.
    public static let builtins: [String: OpenClawThemePalette] = [
${entries.join("\n")}
    ]
}

extension OpenClawThemeTypography {
    /// Each built-in theme's default UI and chat typefaces.
    public static let builtinDefaults: [String: (ui: OpenClawTypeface, chat: OpenClawTypeface)] = [
${typefaces.join("\n")}
    ]
}
`;

const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : null;
const relativeOutput = path.relative(repoRoot, outputPath);
if (checkOnly) {
  if (current === generated) {
    console.log(`OK ${relativeOutput}`);
    process.exit(0);
  }
  console.error(`Out of date ${relativeOutput}.\nRun: pnpm gen:ios-theme-palettes:swift`);
  process.exit(1);
}
if (current !== generated) {
  fs.writeFileSync(outputPath, generated);
  console.log(`Wrote ${relativeOutput}`);
} else {
  console.log(`Unchanged ${relativeOutput}`);
}
