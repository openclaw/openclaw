import "../../styles.css";
import "../../styles/model-providers.css";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { updatePickers } from "../../test-helpers/select-picker.ts";
import { LocalModels } from "./local-models-view.tsx";

afterEach(() => document.body.replaceChildren());

it.each([320, 360, 1280])(
  "keeps each power control under its own column heading at %i pixels",
  async (width) => {
    await page.viewport(width, 800);
    const { container } = mountSolid(() => (
      <LocalModels
        settings={{ unloadAfterMs: { pluggedIn: 0, onBattery: 0 } }}
        saving={null}
        pending={false}
        disabled={false}
        title={null}
        providerOverrides={[]}
        onChange={() => {}}
      />
    ));
    await updatePickers(container);
    const boxes = (selector: string) =>
      [...container.querySelectorAll(selector)].map((cell) => cell.getBoundingClientRect());
    const headings = boxes(".model-providers__local-columns .model-providers__local-cell");
    const cells = boxes(".settings-row .model-providers__local-cell");
    expect(headings).toHaveLength(2);
    expect(cells.map((cell) => Math.round(cell.right))).toEqual(
      headings.map((heading) => Math.round(heading.right)),
    );
    expect(Math.round(cells[0]!.top)).toBe(Math.round(cells[1]!.top));
    expect(cells[0]!.left).toBeGreaterThanOrEqual(0);
  },
);
