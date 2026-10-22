import type { Locator } from "playwright";
import { expect } from "vitest";
import { resolveRenderedColors, type RenderedColor } from "../test-helpers/rendered-colors.ts";

function luminance(color: RenderedColor | undefined): number {
  if (!color || color.alpha !== 1) {
    throw new Error("Attachment error contrast needs an opaque rendered color");
  }
  const linear = [color.red, color.green, color.blue].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear.reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
}

export async function expectAttachmentErrorContrast(notice: Locator, minimumContrast: number) {
  const raw = await notice.evaluate((element) => ({
    foreground: getComputedStyle(element).color,
    background: getComputedStyle(element).backgroundColor,
  }));
  const colors = await notice.page().evaluate(resolveRenderedColors, raw);
  const [a, b] = [luminance(colors.foreground), luminance(colors.background)];
  expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(minimumContrast);
}
