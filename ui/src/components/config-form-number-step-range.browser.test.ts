import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  renderAnalyzedFormFixture,
  renderNumberInputFixture,
  disposeConfigFormFixture,
} from "../test-helpers/config-form-fixtures.tsx";
import { analyzeConfigSchema } from "./config-form.analyze.ts";
import settingsStyles from "../styles/settings.css?inline";

it.each(["0", "-"])(
  "steps the unset WhatsApp media limit draft %s instead of the inherited default",
  async (draft) => {
    const container = document.body.appendChild(document.createElement("div"));
    const onPatch = vi.fn();
    const path = ["channels", "whatsapp", "mediaMaxMb"];
    // Input JSON schema from WhatsAppConfigSchema; the source config omits the default.
    const analysis = analyzeConfigSchema({
      type: "object",
      properties: {
        channels: {
          type: "object",
          properties: {
            whatsapp: {
              type: "object",
              properties: {
                mediaMaxMb: {
                  type: "integer",
                  exclusiveMinimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER,
                  default: 50,
                },
              },
            },
          },
        },
      },
    });
    renderAnalyzedFormFixture(container, analysis, {
      value: { channels: { whatsapp: {} } },
      onPatch,
    });
    try {
      const input = container.querySelector<HTMLInputElement>("input[type=number]")!;
      expect(input.value).toBe("");
      expect(input.placeholder).toContain("50");
      await page.elementLocator(input).click();
      await userEvent.keyboard(draft);
      expect(input.value).toBe(draft === "-" ? "" : "0");
      expect(input.validity.badInput).toBe(draft === "-");
      expect(onPatch).not.toHaveBeenCalled();
      await userEvent.keyboard("{ArrowUp}");
      expect(input.value).toBe("1");
      expect(onPatch).toHaveBeenLastCalledWith(path, 1);
    } finally {
      disposeConfigFormFixture(container);
      container.remove();
    }
  },
);

it("disables stepper buttons at bounds and unknown defaults, preserves defaults and fractional steps, and fits large numbers", async () => {
  await page.viewport(1280, 900);
  const style = document.createElement("style");
  style.textContent = settingsStyles;
  document.head.append(style);
  const container = document.body.appendChild(document.createElement("div"));
  const onPatch = vi.fn();
  try {
    // 1. Unknown default (value === undefined, no schema.default): disable −/+ so + never writes 0→1.
    renderNumberInputFixture(container, {
      schema: { type: "integer", minimum: 1, title: "Unknown default" },
      value: undefined,
      path: ["unknown"],
      onPatch,
      compact: false,
    });
    const unknownButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(".cfg-stepper__button"),
    ];
    expect(unknownButtons.map((button) => button.disabled)).toEqual([true, true]);
    unknownButtons[1]!.click();
    expect(onPatch).not.toHaveBeenCalled();

    // 2. Schema default (600000) steps cleanly to 600001 and 599999.
    renderNumberInputFixture(container, {
      schema: { type: "integer", minimum: 1000, default: 600000, title: "Timeout" },
      value: undefined,
      path: ["timeout"],
      onPatch,
      compact: false,
    });
    const defaultButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(".cfg-stepper__button"),
    ];
    expect(defaultButtons.map((button) => button.disabled)).toEqual([false, false]);
    defaultButtons[1]!.click();
    expect(onPatch).toHaveBeenLastCalledWith(["timeout"], 600001);
    defaultButtons[0]!.click();
    expect(onPatch).toHaveBeenLastCalledWith(["timeout"], 599999);

    // 3. Fractional step respects min/max bounds and disables − at min, + at max.
    onPatch.mockClear();
    renderNumberInputFixture(container, {
      schema: { type: "number", multipleOf: 0.1, minimum: 0, maximum: 1, title: "Ratio" },
      value: 0,
      path: ["ratio"],
      onPatch,
      compact: false,
    });
    expect(
      [...container.querySelectorAll<HTMLButtonElement>(".cfg-stepper__button")].map(
        (button) => button.disabled,
      ),
    ).toEqual([true, false]);

    renderNumberInputFixture(container, {
      schema: { type: "number", multipleOf: 0.1, minimum: 0, maximum: 1, title: "Ratio" },
      value: 0.2,
      path: ["ratio"],
      onPatch,
      compact: false,
    });
    container.querySelectorAll<HTMLButtonElement>(".cfg-stepper__button")[1]!.click();
    expect(onPatch).toHaveBeenLastCalledWith(["ratio"], 0.3);

    renderNumberInputFixture(container, {
      schema: { type: "number", multipleOf: 0.1, minimum: 0, maximum: 1, title: "Ratio" },
      value: 1,
      path: ["ratio"],
      onPatch,
      compact: false,
    });
    expect(
      [...container.querySelectorAll<HTMLButtonElement>(".cfg-stepper__button")].map(
        (button) => button.disabled,
      ),
    ).toEqual([false, true]);

    // 4. Large desktop values like 134217728 fit without horizontal clipping.
    renderNumberInputFixture(container, {
      schema: { type: "integer", minimum: 0, title: "Memory bytes" },
      value: 134217728,
      path: ["memoryBytes"],
      onPatch,
      compact: false,
    });
    const largeInput = container.querySelector<HTMLInputElement>("input[type=number]")!;
    expect(largeInput.value).toBe("134217728");
    expect(largeInput.getBoundingClientRect().width).toBeGreaterThan(72);
    expect(largeInput.scrollWidth).toBeLessThanOrEqual(largeInput.clientWidth + 1);
  } finally {
    disposeConfigFormFixture(container);
    container.remove();
    style.remove();
  }
});

it("shows the unit and a readable conversion next to numeric fields", () => {
  const container = document.body.appendChild(document.createElement("div"));
  const analysis = analyzeConfigSchema({
    type: "object",
    properties: { timeoutMs: { type: "integer", minimum: 0 } },
  });
  renderAnalyzedFormFixture(container, analysis, {
    value: { timeoutMs: 600_000 },
    uiHints: { timeoutMs: { unit: "ms" } },
    onPatch: vi.fn(),
  });
  try {
    expect(container.querySelector(".cfg-unit")?.textContent).toBe("ms → 10 min");
  } finally {
    disposeConfigFormFixture(container);
    container.remove();
  }
});
