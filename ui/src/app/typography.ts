import { UI_APPEARANCE_TYPEFACE_VALUES } from "../../../packages/gateway-protocol/src/schema/ui-appearance-typefaces.ts";
import { isBuiltinThemeId } from "../../../packages/gateway-protocol/src/theme-ids.ts";
import { listen } from "../lib/reactive/listener.ts";
import { inferControlUiPublicAssetPath } from "./public-assets.ts";
import type { ThemeName } from "./theme.ts";

export { normalizeTypefaceOverride } from "./settings-contract.ts";
export type TypefaceId = (typeof UI_APPEARANCE_TYPEFACE_VALUES)[number];
export type TypefacePair = { ui: TypefaceId; chat: TypefaceId };

const FONT_FALLBACKS = {
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace',
};
const TYPEFACE_METADATA: Record<
  TypefaceId,
  { label: string; family?: string; kind: keyof typeof FONT_FALLBACKS }
> = {
  "instrument-sans": { label: "Instrument Sans", kind: "sans" },
  geist: { label: "Geist", kind: "sans" },
  "dm-sans": { label: "DM Sans", kind: "sans" },
  "ibm-plex-sans": { label: "IBM Plex Sans", kind: "sans" },
  "space-grotesk": { label: "Space Grotesk", kind: "sans" },
  "atkinson-hyperlegible": {
    label: "Atkinson Hyperlegible",
    family: "Atkinson Hyperlegible Next",
    kind: "sans",
  },
  fraunces: { label: "Fraunces", kind: "serif" },
  lora: { label: "Lora", kind: "serif" },
  "jetbrains-mono": { label: "JetBrains Mono", kind: "mono" },
  system: { label: "System", kind: "sans" },
};

export const TYPEFACES = Object.fromEntries(
  UI_APPEARANCE_TYPEFACE_VALUES.map((id) => {
    const { label, family = label, kind } = TYPEFACE_METADATA[id];
    const stack = id === "system" ? FONT_FALLBACKS.sans : `"${family}", ${FONT_FALLBACKS[kind]}`;
    return [id, { label, stack, asset: id === "system" ? undefined : `fonts/${id}.css` }] as const;
  }),
  // SAFETY: Mapping the complete wire tuple emits one typed entry for every TypefaceId.
) as Record<
  TypefaceId,
  { label: string; stack: string; asset: `fonts/${TypefaceId}.css` | undefined }
>;

export const THEME_TYPEFACES = {
  claw: { ui: "instrument-sans", chat: "instrument-sans" },
  knot: { ui: "geist", chat: "geist" },
  dash: { ui: "dm-sans", chat: "fraunces" },
  absolutely: { ui: "space-grotesk", chat: "lora" },
  tide: { ui: "ibm-plex-sans", chat: "ibm-plex-sans" },
  beacon: { ui: "atkinson-hyperlegible", chat: "atkinson-hyperlegible" },
  phosphor: { ui: "jetbrains-mono", chat: "jetbrains-mono" },
  crt: { ui: "jetbrains-mono", chat: "jetbrains-mono" },
  manuscript: { ui: "lora", chat: "lora" },
  rose: { ui: "dm-sans", chat: "dm-sans" },
  miami: { ui: "space-grotesk", chat: "space-grotesk" },
  custom: { ui: "system", chat: "system" },
} satisfies Record<ThemeName, TypefacePair>;

export function resolveTypefaces(
  theme: ThemeName,
  ui?: TypefaceId,
  chat?: TypefaceId,
): TypefacePair {
  const defaults = THEME_TYPEFACES[isBuiltinThemeId(theme) ? theme : "custom"];
  return { ui: ui ?? defaults.ui, chat: chat ?? defaults.chat };
}

export function loadTypefaceStylesheet(face: TypefaceId): HTMLLinkElement | undefined {
  const id = `openclaw-typeface-${face}`;
  const asset = TYPEFACES[face].asset;
  if (!asset) {
    return undefined;
  }
  const existing = document.getElementById(id);
  if (existing instanceof HTMLLinkElement) {
    return existing;
  }
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = inferControlUiPublicAssetPath(asset);
  listen(link, "error", () => link.remove(), { once: true });
  document.head.append(link);
  return link;
}

export function syncTypefaceStylesheets(faces: TypefacePair): void {
  if (typeof document === "undefined") {
    return;
  }
  for (const face of new Set([faces.ui, faces.chat])) {
    const id = `openclaw-font-preload-${face}`;
    if (face !== "system" && !document.getElementById(id)) {
      const link = document.createElement("link");
      link.id = id;
      link.rel = "preload";
      link.as = "font";
      link.type = "font/woff2";
      link.crossOrigin = "anonymous";
      const file = face === "atkinson-hyperlegible" ? "atkinson-hyperlegible-next" : face;
      link.href = inferControlUiPublicAssetPath(`fonts/${file}-latin.woff2`);
      document.head.append(link);
    }
  }
  loadTypefaceStylesheet(faces.ui);
  loadTypefaceStylesheet(faces.chat);
  loadTypefaceStylesheet("jetbrains-mono");
}

export function whenTypefacesReady(faces: TypefacePair, ready: () => void): () => void {
  if (typeof document === "undefined") {
    ready();
    return () => {};
  }
  syncTypefaceStylesheets(faces);
  const fonts = document.fonts;
  if (typeof fonts?.load !== "function") {
    ready();
    return () => {};
  }
  const needed = [...new Set([faces.ui, faces.chat])].filter((face) => face !== "system");
  if (needed.length === 0) {
    ready();
    return () => {};
  }
  const extended =
    (document.body?.textContent?.slice(0, 8192) ?? "").match(/[\u0100-\u02ff\u1d00-\u1eff]/)?.[0] ??
    "";
  const sample = extended ? `OpenClaw${extended}` : "OpenClaw";
  let cancelled = false;
  let pending = 0;
  const cleanups: Array<() => void> = [];
  const finish = () => {
    if (cancelled) {
      return;
    }
    pending -= 1;
    if (pending === 0) {
      ready();
    }
  };
  const loadFace = (spec: string) => {
    if (typeof fonts.check === "function" && fonts.check(spec, sample)) {
      return false;
    }
    pending += 1;
    void fonts
      .load(spec, sample)
      .catch(() => [])
      .finally(finish);
    return true;
  };
  for (const face of needed) {
    const link = loadTypefaceStylesheet(face);
    if (!link) {
      continue;
    }
    const { label, family = label } = TYPEFACE_METADATA[face];
    const spec = `400 16px "${family}"`;
    if (link.sheet) {
      loadFace(spec);
      continue;
    }
    pending += 1;
    const onSettled = (event: Event) => {
      stops.forEach((stop) => stop());
      if (cancelled || event.type === "error") {
        finish();
        return;
      }
      if (!loadFace(spec)) {
        finish();
      } else {
        pending -= 1;
      }
    };
    const stops = [listen(link, "load", onSettled), listen(link, "error", onSettled)];
    cleanups.push(...stops);
  }
  if (pending === 0) {
    ready();
    return () => {};
  }
  return () => {
    cancelled = true;
    cleanups.forEach((stop) => stop());
  };
}

export function loadTypefaceSpecimens(): void {
  UI_APPEARANCE_TYPEFACE_VALUES.forEach(loadTypefaceStylesheet);
}

export function applyTypefaceOverrides(ui?: TypefaceId, chat?: TypefaceId): void {
  for (const [property, face] of [
    ["--font-body", ui],
    ["--font-chat", chat],
  ] as const) {
    if (face) {
      document.documentElement.style.setProperty(property, TYPEFACES[face].stack);
    } else {
      document.documentElement.style.removeProperty(property);
    }
  }
}
