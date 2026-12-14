import "../../styles.css";
import "../../styles/model-providers.css";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { updatePickers } from "../../test-helpers/select-picker.ts";
import { LocalModels } from "./local-models-view.tsx";

afterEach(() => document.body.replaceChildren());

const mountLocalModels = () =>
  mountSolid(() => (
    <LocalModels
      settings={{
        preloadOnChatOpen: { pluggedIn: true, onBattery: true },
        unloadAfterMs: { pluggedIn: 0, onBattery: 0 },
      }}
      saving={null}
      pending={false}
      disabled={false}
      title={null}
      providerOverrides={[]}
      onChange={() => {}}
    />
  ));

it("counts the unload time from the model's last use, which a chat open also is", () => {
  const { container } = mountLocalModels();
  expect(container.querySelectorAll(".settings-row")[1]?.textContent).toContain(
    "Unload the model when this much time has passed since the model was last used.",
  );
});

it.each([320, 360, 1280])(
  "keeps each power control under its own column heading at %i pixels",
  async (width) => {
    await page.viewport(width, 800);
    const { container } = mountLocalModels();
    await updatePickers(container);
    const boxes = (selector: string) =>
      [...container.querySelectorAll(selector)].map((cell) => cell.getBoundingClientRect());
    const headings = boxes(".model-providers__local-columns .model-providers__local-cell");
    const cells = boxes(".settings-row .model-providers__local-cell");
    expect(headings).toHaveLength(2);
    // Two rows (preload, unload), each with one cell per heading.
    expect(cells.map((cell) => Math.round(cell.right))).toEqual(
      [...headings, ...headings].map((heading) => Math.round(heading.right)),
    );
    for (const row of [0, 2]) {
      expect(Math.round(cells[row]!.top)).toBe(Math.round(cells[row + 1]!.top));
      expect(cells[row]!.left).toBeGreaterThanOrEqual(0);
    }
  },
);
