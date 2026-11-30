import { expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { curatedSettingsPresentation } from "./curated-settings-presentation.ts";
import { CuratedSettingsPanel } from "./curated-settings.tsx";

const seed = 0xc7eb1331;
let state = seed;
function sample(max: number) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return (state >>> 16) % max;
}

const cases = [
  { admitted: 0, draft: "-" },
  { admitted: (1 + sample(49)) / 100, draft: "." },
  { admitted: (51 + sample(48)) / 100, draft: `0.${1 + sample(9)}e-` },
];

it.each(cases)(
  "distinguishes unfinished numeric input $draft from a clear (admitted $admitted)",
  async ({ admitted, draft }) => {
    const onPatch = vi.fn();
    const dreaming = { phases: { light: { dedupeSimilarity: admitted } } };
    const section = ["plugins", "entries", "memory-core", "config", "dreaming"];
    const view = mountSolid(() => (
      <CuratedSettingsPanel
        presentation={curatedSettingsPresentation("memory-dreaming-settings")}
        config={{ plugins: { entries: { "memory-core": { config: { dreaming } } } } }}
        parameters={{ configOwner: "memory-core" }}
        messageParameters={{ plugin: "memory-core" }}
        support="supported"
        disabled={false}
        onPatch={onPatch}
      />
    ));
    try {
      flush();
      // The field was always visible before phase details became a disclosure.
      const disclosure = view.queryByRole("button", { name: "Light phase" });
      if (disclosure) {
        await page.elementLocator(disclosure).click();
      }
      const input = view.getByLabelText<HTMLInputElement>("Dedupe similarity");
      expect(input.value).toBe(String(admitted));
      const selectAll =
        navigator.platform === "MacIntel" ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}";
      await page.elementLocator(input).click();
      await userEvent.keyboard(selectAll + draft);
      expect(input.value).toBe("");
      expect(input.validity.badInput).toBe(true);
      await userEvent.keyboard("{Tab}");

      const context = `seed=0x${seed.toString(16)}, draft=${draft}, admitted=${admitted}`;
      expect({ value: input.value, patches: onPatch.mock.calls }, context).toEqual({
        value: String(admitted),
        patches: [],
      });

      if (admitted === 0) {
        // Same empty DOM value, but on blur a real deletion must reach the owner.
        await page.elementLocator(input).click();
        await userEvent.keyboard(selectAll + "{Backspace}");
        expect(input.value).toBe("");
        expect(input.validity.badInput).toBe(false);
        await userEvent.keyboard("{Tab}");
        expect(onPatch.mock.calls).toEqual([
          [section, ["phases", "light", "dedupeSimilarity"], undefined],
        ]);
      }
    } finally {
      view.unmount();
    }
  },
);
