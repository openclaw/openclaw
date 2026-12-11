function linearChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function luminance(color: string): number {
  const read = (offset: number) =>
    linearChannel(Number.parseInt(color.slice(offset, offset + 2), 16));
  return 0.2126 * read(1) + 0.7152 * read(3) + 0.0722 * read(5);
}

export function controlUiAccentInk(accent: string): "#000000" | "#ffffff" {
  if (!/^#[0-9a-f]{6}$/i.test(accent)) {
    return "#ffffff";
  }
  // Black and white reach equal WCAG contrast at relative luminance 0.179.
  return luminance(accent) > 0.179 ? "#000000" : "#ffffff";
}

export function mixControlUiHex(color: string, target: number, amount: number): string {
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(
        Number.parseInt(color.slice(offset, offset + 2), 16) * (1 - amount) + target * amount,
      )
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

export function controlUiAccentStates(
  color: string,
  hover?: string,
  foreground: string = controlUiAccentInk(color),
  minimumNormalContrast?: number,
) {
  const inkLuminance = luminance(foreground);
  const contrast = (background: string) => {
    const fill = luminance(background);
    return (Math.max(fill, inkLuminance) + 0.05) / (Math.min(fill, inkLuminance) + 0.05);
  };
  const pair = (preferred: string, amount: number, minimumContrast = 4.5) => {
    let background = preferred;
    // Preserve authored ink too; deepen the fill only as far as readability requires.
    const target = inkLuminance > 0.179 ? 0 : 255;
    for (
      let percent = Math.round(amount * 100);
      contrast(background) < minimumContrast && percent <= 100;
      percent++
    ) {
      background = mixControlUiHex(color, target, percent / 100);
    }
    return { background, foreground };
  };
  return {
    normal:
      minimumNormalContrast === undefined
        ? { background: color, foreground }
        : pair(color, 0, minimumNormalContrast),
    hover: pair(hover ?? mixControlUiHex(color, 255, 0.18), 0.18),
    active: pair(mixControlUiHex(color, 0, 0.12), 0.12),
  };
}

export function controlUiAccentFocus(color: string, surfaces: readonly string[]): string {
  const backgrounds = [color, ...surfaces].map((background) => luminance(background) + 0.05);
  let best = 0;
  let bestContrast = 0;
  // A neutral midtone can contrast with both a dark control and a light page.
  for (let channel = 0; channel <= 255; channel++) {
    const value = linearChannel(channel) + 0.05;
    const contrast = Math.min(...backgrounds.map((bg) => Math.max(bg / value, value / bg)));
    if (contrast > bestContrast) {
      best = channel;
      bestContrast = contrast;
    }
  }
  return "#" + best.toString(16).padStart(2, "0").repeat(3);
}
