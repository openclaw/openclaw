import { createChangeListeners } from "../../../src/shared/listeners.js";
import { prepareParticipantPalette } from "../lib/chat/participant-colors.ts";
import { resolveThemeColor } from "../lib/theme-color.ts";
import { controlUiDocumentHead } from "./control-ui-document-head.ts";
import { controlUiPaletteStyle } from "./control-ui-palette-style.ts";
import { applyControlUiThemeAccent, syncControlUiThemeLinks } from "./control-ui-theme-colors.ts";

let participantPaletteValue: ReturnType<typeof prepareParticipantPalette> | undefined;
let participantPaletteKey = "";
const participantPaletteListeners = createChangeListeners();

export const controlUiParticipantPalette = {
  get current() {
    return participantPaletteValue;
  },
  subscribe: participantPaletteListeners.subscribe,
};

let operatorSeamColor: string | undefined;
let operatorSeamRoot: HTMLElement | undefined;
let userAccentOverride: string | undefined;
let resolvedAccentOverride: string | null = null;
const appliedColorListeners = createChangeListeners();

export const controlUiAppliedColors = {
  get accentOverride() {
    return resolvedAccentOverride;
  },
  subscribe: appliedColorListeners.subscribe,
};
const systemChromeRevisions = new WeakMap<
  HTMLElement,
  {
    source: string;
    palette: string;
    narrowCanvas: boolean;
    navScrim: boolean;
    pageBackground: string;
    canvasBackground: string;
  }
>();

type ControlUiShellChrome = {
  contentCanvas: boolean;
  navScrim: boolean;
};

let committedShell: ControlUiShellChrome = { contentCanvas: false, navScrim: false };

const NAV_SCRIM_ALPHA = 0.44;

function behindNavScrim(color: string): string {
  if (!/^#[\da-f]{6}$/iu.test(color)) {
    return color;
  }
  return `#${[1, 3, 5]
    .map((index) =>
      Math.round(Number.parseInt(color.slice(index, index + 2), 16) * (1 - NAV_SCRIM_ALPHA))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function syncControlUiSystemChrome(
  paletteChanged = false,
  shell?: ControlUiShellChrome,
): void {
  if (typeof document === "undefined") {
    return;
  }
  const root = document.documentElement;
  committedShell = shell ?? committedShell;
  const { contentCanvas, navScrim } = committedShell;
  const narrow = globalThis.matchMedia(
    "(max-width: 768px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)",
  ).matches;
  const narrowCanvas = narrow && contentCanvas;
  const documentCanvas = narrowCanvas || navScrim;
  const revision = (style: string | null) =>
    JSON.stringify([root.dataset.theme, root.dataset.themeMode, style, narrowCanvas, navScrim]);
  const source = revision(root.getAttribute("style"));
  const previous = systemChromeRevisions.get(root);
  if (!paletteChanged && previous?.source === source) {
    return;
  }
  const palette = JSON.stringify([
    root.dataset.theme,
    root.dataset.themeMode,
    controlUiPaletteStyle(root),
  ]);
  const publishBackground = (pageBackground: string, canvasBackground: string) => {
    const surface = narrowCanvas ? canvasBackground || pageBackground : pageBackground;
    if (!surface) {
      return;
    }
    const background = navScrim ? behindNavScrim(surface) : surface;
    root.style.backgroundColor = documentCanvas ? background : "";
    document.body.style.backgroundColor = documentCanvas ? background : "";
    for (const meta of controlUiDocumentHead().themeColors) {
      meta.content = background;
      meta.removeAttribute("media");
    }
    systemChromeRevisions.set(root, {
      source: revision(root.getAttribute("style")),
      palette,
      narrowCanvas,
      navScrim,
      pageBackground,
      canvasBackground,
    });
  };
  if (!paletteChanged && previous?.palette === palette) {
    if (previous.narrowCanvas === narrowCanvas && previous.navScrim === navScrim) {
      systemChromeRevisions.set(root, { ...previous, source });
    } else {
      publishBackground(previous.pageBackground, previous.canvasBackground);
    }
    return;
  }
  const { computedStyle, canvas, nextParticipantKey, participantColors } =
    syncControlUiThemeLinks();
  if (participantColors && nextParticipantKey !== participantPaletteKey) {
    participantPaletteKey = nextParticipantKey;
    participantPaletteValue = prepareParticipantPalette(participantColors);
    participantPaletteListeners.publish();
  }
  publishBackground(resolveThemeColor(computedStyle, "--bg"), canvas);
  appliedColorListeners.publish();
}

export function applyControlUiAccent(userAccent?: string): void {
  userAccentOverride = userAccent;
  resolvedAccentOverride = applyControlUiThemeAccent(
    userAccentOverride === "theme" ? undefined : (userAccentOverride ?? operatorSeamColor),
  );
}

export function applyControlUiOperatorSeamColor(seamColor?: string): boolean {
  const root = document.documentElement;
  if (operatorSeamColor === seamColor && (seamColor === undefined || operatorSeamRoot === root)) {
    return false;
  }
  operatorSeamRoot = root;
  operatorSeamColor = seamColor;
  applyControlUiAccent(userAccentOverride);
  syncControlUiSystemChrome(true);
  return true;
}
