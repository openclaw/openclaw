import { flush } from "solid-js";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { cleanupSolid, mountSolid } from "../test-helpers/mount-solid.ts";
import { OptionCard } from "./option-card.tsx";
import baseStyles from "../styles/base.css?inline";
import optionCardStyles from "../styles/option-card.css?inline";

const RTL_CASES = [
  {
    locale: "en",
    dir: "ltr",
    question: "How would you like to get started?",
    options: [
      {
        value: "guided",
        label: "Guided setup",
        description:
          "Walk through the workspace, model provider, and channel defaults step by step.",
        recommended: true,
      },
      {
        value: "manual",
        label: "Manual",
        description: "Keep the default settings and adjust individual options later on your own.",
      },
    ],
  },
  {
    locale: "fa",
    dir: "rtl",
    question: "چگونه می‌خواهید شروع کنید؟",
    options: [
      {
        value: "guided",
        label: "راه‌اندازی هدایت‌شده",
        description:
          "تنظیمات فضای کاری، ارائه‌دهنده مدل و کانال‌های پیش‌فرض را به‌صورت گام‌به‌گام بررسی کنید.",
        recommended: true,
      },
      {
        value: "manual",
        label: "دستی",
        description:
          "تنظیمات پیش‌فرض را نگه دارید و گزینه‌های موردنظر را بعداً به‌صورت دستی تغییر دهید.",
      },
    ],
  },
  {
    locale: "ar",
    dir: "rtl",
    question: "كيف تريد أن تبدأ؟",
    options: [
      {
        value: "guided",
        label: "الإعداد الموجّه",
        description: "راجع إعدادات مساحة العمل ومزوّد النموذج والقنوات الافتراضية خطوة بخطوة.",
        recommended: true,
      },
      {
        value: "manual",
        label: "يدوي",
        description: "احتفظ بالإعدادات الافتراضية وعدّل الخيارات الفردية لاحقًا بنفسك.",
      },
    ],
  },
] as const;

let styleElement: HTMLStyleElement | undefined;
let previousDir = "";
let previousLang = "";
let previousViewport: { width: number; height: number } | undefined;

afterEach(async () => {
  cleanupSolid();
  styleElement?.remove();
  styleElement = undefined;
  document.documentElement.dir = previousDir;
  document.documentElement.lang = previousLang;
  if (previousViewport) {
    await page.viewport(previousViewport.width, previousViewport.height);
    previousViewport = undefined;
  }
});

it.each(RTL_CASES)(
  "aligns choice labels and wrapped descriptions to reading start in $locale ($dir)",
  async ({ locale, dir, question, options }) => {
    previousDir = document.documentElement.dir;
    previousLang = document.documentElement.lang;
    previousViewport = { width: innerWidth, height: innerHeight };
    await page.viewport(390, 844);

    document.documentElement.lang = locale;
    document.documentElement.dir = dir;

    styleElement = document.createElement("style");
    styleElement.textContent = [baseStyles, optionCardStyles].join("\n");
    document.head.append(styleElement);

    const view = mountSolid(() => (
      <div style={{ width: "360px" }}>
        <OptionCard props={{ header: "Onboarding", question, options }} />
      </div>
    ));
    flush();

    const choices = view.getAllByRole("radio");
    expect(choices).toHaveLength(2);

    for (const choice of choices) {
      const copy = choice.querySelector<HTMLElement>(".option-card__choice-copy");
      const label = choice.querySelector<HTMLElement>("strong");
      const description = choice.querySelector<HTMLElement>(".option-card__description");
      expect(copy).not.toBeNull();
      expect(label).not.toBeNull();
      expect(description).not.toBeNull();

      expect(getComputedStyle(choice).direction).toBe(dir);

      const copyRect = copy!.getBoundingClientRect();
      for (const element of [label!, description!]) {
        const range = document.createRange();
        range.selectNodeContents(element);
        const lineRects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0);
        expect(lineRects.length).toBeGreaterThan(0);

        for (const line of lineRects) {
          if (dir === "rtl") {
            expect(Math.abs(copyRect.right - line.right)).toBeLessThanOrEqual(1);
          } else {
            expect(Math.abs(line.left - copyRect.left)).toBeLessThanOrEqual(1);
          }
        }
      }
    }
  },
);
