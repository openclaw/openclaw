import { BACKGROUND_IMAGE_OPACITY_CAP } from "./session-background-opacity.ts";

type Rgb = readonly number[];

function luminance(rgb: Rgb): number {
  const channels = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrast(first: Rgb, second: Rgb): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}


/** Bound every possible image pixel, not a sparse sample of a particular photograph. */
export function backgroundImageOpacityLimit(
  surface: Rgb,
  foregrounds: readonly Rgb[],
  minimumContrast = 4.5,
): number {
  if (!foregrounds.length) {
    return 0;
  }
  const composite = (foreground: Rgb, background: Rgb): Rgb => {
    const alpha = (foreground[3] ?? 255) / 255;
    return foreground
      .slice(0, 3)
      .map((value, index) => value * alpha + background[index]! * (1 - alpha));
  };
  const preservesContrast = (opacity: number) =>
    foregrounds.every((foreground) => {
      // Preserve an imported palette's existing contrast when it is already below AA.
      const target = Math.min(minimumContrast, contrast(surface, composite(foreground, surface)));
      const extremes = [0, 255].map((channel) =>
        surface.map((value) => value * (1 - opacity) + channel * opacity),
      );
      const low = luminance(extremes[0]!);
      const high = luminance(extremes[1]!);
      // Alpha text changes with the image too. Bound both ranges rather than
      // treating a color composited against the plain canvas as fixed.
      const textLow = luminance(composite(foreground, extremes[0]!));
      const textHigh = luminance(composite(foreground, extremes[1]!));
      if (textLow <= high && textHigh >= low) {
        return target <= 1;
      }
      return textLow > high
        ? (textLow + 0.05) / (high + 0.05) >= target
        : (low + 0.05) / (textHigh + 0.05) >= target;
    });
  let low = 0;
  let high = BACKGROUND_IMAGE_OPACITY_CAP;
  for (let step = 0; step < 16; step++) {
    const middle = (low + high) / 2;
    if (preservesContrast(middle)) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return low;
}

/** Ignore preference-only refreshes; only the actual painted palette invalidates contrast. */
export function backgroundPaletteKey(element: HTMLElement): string {
  const style = getComputedStyle(element);
  return JSON.stringify([
    element.ownerDocument.documentElement.dataset.theme,
    ...["--bg-content", "--bg", "--text", "--text-strong", "--muted", "--chat-text"].map((token) =>
      style.getPropertyValue(token),
    ),
  ]);
}

/** Resolve palette CSS with the browser, including color-mix/oklch imported themes. */
export function readBackgroundOpacityLimit(element: HTMLElement): number {
  const canvas = element.ownerDocument.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pixels = canvas.getContext("2d", { willReadFrequently: true });
  if (!pixels) {
    return 0;
  }
  const probe = element.ownerDocument.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  probe.style.backgroundColor = "var(--bg-content, var(--bg))";
  element.append(probe);
  try {
    const color = (value: string): number[] => {
      pixels.clearRect(0, 0, 1, 1);
      pixels.fillStyle = value;
      pixels.fillRect(0, 0, 1, 1);
      return [...pixels.getImageData(0, 0, 1, 1).data];
    };
    const surface = color(getComputedStyle(probe).backgroundColor);
    if (surface[3] !== 255) {
      return 0;
    }
    const foregrounds = [
      "var(--text)",
      "var(--text-strong)",
      "var(--muted)",
      "var(--chat-text, var(--text))",
    ].map((token) => {
      probe.style.color = token;
      return color(getComputedStyle(probe).color);
    });
    const theme = element.ownerDocument.documentElement.dataset.theme;
    const minimumContrast = theme === "beacon" || theme === "beacon-light" ? 7 : 4.5;
    return backgroundImageOpacityLimit(surface.slice(0, 3), foregrounds, minimumContrast);
  } finally {
    probe.remove();
  }
}
