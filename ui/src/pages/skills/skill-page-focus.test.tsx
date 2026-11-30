// @vitest-environment jsdom

import { createMemo, createSignal } from "solid-js";
import { expect, it } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type { ClawHubSkillDetail } from "../../lib/skills/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createProps } from "./view.test-support.ts";
import { Skills } from "./view.tsx";

const seed = 0x6a310;
let sample = seed;
const scenarios = (
  ["wait", "move before opening", "move while loading", "release while loading"] as const
).map((action) => {
  sample = (Math.imul(sample, 1664525) + 1013904223) >>> 0;
  return { action, useSearch: sample >= 0x80000000 };
});

it.each(scenarios)(
  `hands off focus when a pending catalog skill becomes ready after: $action (seed ${seed})`,
  async ({ action, useSearch }) => {
    const detail = createDeferred<ClawHubSkillDetail>();
    const [reference, open] = createSignal<string | null>(null);
    const mounted = mountSolid(() => {
      const readClawHubDetail = createMemo(() => detail.promise);
      const props = createMemo(() =>
        createProps({ clawhubDetailRef: reference(), readClawHubDetail }),
      );
      return (
        <>
          <input aria-label="Global search" />
          <button type="button">Workspace menu</button>
          <Skills {...props()} />
        </>
      );
    });
    try {
      const shellControl = useSearch
        ? mounted.getByRole("textbox", { name: "Global search" })
        : mounted.getByRole("button", { name: "Workspace menu" });
      const movedBeforeOpening = action === "move before opening";
      if (movedBeforeOpening) {
        shellControl.focus();
      }
      open("@fixture/field-notebook");
      const region = await waitForSolid(() => mounted.getByRole("region", { name: "Skills" }));
      await waitForSolid(() =>
        expect(region.querySelector('[aria-busy="true"] [role="status"]')).not.toBeNull(),
      );
      const name = "Field Notebook";
      const heading = () => mounted.queryByRole("heading", { name, level: 1 });
      expect(heading()).toBeNull();
      expect(document.activeElement).toBe(movedBeforeOpening ? shellControl : region);

      if (action === "move while loading" || action === "release while loading") {
        shellControl.focus();
        expect(document.activeElement).toBe(shellControl);
        if (action === "release while loading") {
          shellControl.blur();
          expect(document.activeElement).toBe(document.body);
        }
      }
      detail.resolve({
        skill: { slug: "field-notebook", displayName: name, createdAt: 1, updatedAt: 2 },
      });
      await waitForSolid(() =>
        expect(heading(), "catalog skill title did not render").not.toBeNull(),
      );
      expect(document.activeElement, "focus after the catalog skill title renders").toBe(
        movedBeforeOpening || action === "move while loading" ? shellControl : heading(),
      );
    } finally {
      mounted.unmount();
    }
  },
);
