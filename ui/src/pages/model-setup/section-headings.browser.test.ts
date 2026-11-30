import { expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import "../../components/modal-dialog.tsx";
import "../../styles.css";
import "../../styles/settings.css";
import "../../styles/model-setup.css";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { detected, disposeViews, mount, props } from "./test-helpers/view.test-support.tsx";

it("aligns model discovery headings with their descriptions and choices", async () => {
  const seed = 0x6c0539e0;
  let state = seed;
  // Cover a compact phone, intermediate dialog widths, and the desktop width cap.
  const widths = [
    320,
    ...[360, 420, 500].map((start) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return start + (state % 32);
    }),
    800,
  ];
  await page.viewport(widths[0]!, 850);
  const shown = vi.fn();
  const container = mount(
    props({
      embedded: true,
      discoveryOpen: true,
      onDiscoveryShown: shown,
      page: {
        phase: "ready",
        result: {
          ...detected,
          candidates: [],
          authOptions: [],
          manualProviders: [],
          prepareOptions: [{ id: "local-runner", label: "Local model runner" }],
          recommendedInstalls: [
            {
              id: "local-service",
              label: "Local model service",
              hint: "Run a model on this computer",
              website: "https://example.invalid/models",
              icon: "https://example.invalid/local-service.svg",
            },
          ],
        },
      },
    }),
  );
  onTestFinished(() => {
    disposeViews();
    container.remove();
  });
  await waitForSolid(() => expect(shown).toHaveBeenCalledOnce());
  await document.fonts.ready;

  const sections = [...container.querySelectorAll(".model-setup section")];
  expect(sections.map((section) => section.querySelector("h2")?.textContent)).toEqual([
    "Recommended installs",
    "Run a model locally",
  ]);
  for (const width of widths) {
    await page.viewport(width, 850);
    for (const section of sections) {
      const heading = section.querySelector("h2")!;
      const description = section.querySelector("p")!;
      const choices = section.querySelector(".model-setup__recommendations, .model-setup__rows")!;
      const title = heading.getBoundingClientRect();
      const copy = description.getBoundingClientRect();
      const body = choices.getBoundingClientRect();
      const context = `seed 0x${seed.toString(16)}, ${width}px: ${heading.textContent}`;
      expect(title.height, context).toBeGreaterThan(0);
      expect(copy.height, context).toBeGreaterThan(0);
      expect(body.height, context).toBeGreaterThan(0);
      expect.soft(title.left, context).toBeCloseTo(body.left, 0);
      expect.soft(copy.left, context).toBeCloseTo(body.left, 0);
      const headingGap = copy.top - title.bottom;
      expect.soft(headingGap, context).toBeGreaterThanOrEqual(0);
      expect.soft(headingGap, context).toBeLessThan(body.top - copy.bottom);
    }
  }
});
