import { expect, it } from "vitest";
import { readStyles, styleDocument, styleFixture } from "./style-fixture.test-support.ts";

const fixture = styleFixture("option-card-direction-", { required: true });
const css = readStyles("styles/option-card");

fixture.describe("onboarding option card reading direction", () => {
  it.each([
    ["en", "ltr", "Continue", "Choose this option to continue"],
    ["fa", "rtl", "ادامه", "این گزینه را برای ادامه انتخاب کنید"],
    ["ar", "rtl", "متابعة", "اختر هذا الخيار للمتابعة"],
  ])(
    "aligns a short option label with its longer description in %s",
    async (locale, dir, label, description) => {
      const markup = `<section class="option-card"><div class="option-card__choices"><button type="button" class="option-card__choice" role="radio" aria-checked="false"><span class="option-card__choice-copy"><strong>${label}</strong><span class="option-card__description">${description}</span></span></button></div></section>`;
      await fixture.withPage(
        locale,
        styleDocument(css, markup, `lang="${locale}" dir="${dir}"`),
        async (page) => {
          const choice = page.getByRole("radio");
          const offset = await choice.evaluate((button) => {
            const labelElement = button.querySelector("strong")!;
            const labelBox = labelElement.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(labelElement);
            const text = range.getBoundingClientRect();
            return getComputedStyle(labelElement).direction === "rtl"
              ? labelBox.right - text.right
              : text.left - labelBox.left;
          });
          expect(Math.abs(offset)).toBeLessThan(1);
        },
      );
    },
  );
});
