import { expect, test } from "vitest";
import { SUPPORTED_LOCALES } from "./control-ui-locale.js";
import { firstRunWelcomeCopy } from "./first-run-welcome.js";

test("every saved welcome title starts with one lobster before its localized wording", () => {
  for (const locale of SUPPORTED_LOCALES) {
    const { title } = firstRunWelcomeCopy(locale, "Molty");
    expect(title, locale).toMatch(/^🦞 (?!🦞)\S/u);
  }
  expect(firstRunWelcomeCopy("ja-JP", "Molty").title).toBe("🦞 OpenClaw へようこそ");
});
