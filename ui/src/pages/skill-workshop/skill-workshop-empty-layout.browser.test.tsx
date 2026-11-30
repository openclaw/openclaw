import type { SkillsWorkshopListResult } from "@openclaw/gateway-protocol";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../styles.css";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createContext, createRuntimeConfigStub } from "./skill-workshop-page.test-support.ts";
import { SkillWorkshopPage } from "./skill-workshop-page.tsx";

const seed = 199189;
let sample = seed;
// Cover the single-column and desktop layouts without relying on a single viewport.
const widths = [
  { min: 360, max: 430 },
  { min: 820, max: 900 },
  { min: 1120, max: 1440 },
].map(({ min, max }) => {
  sample = (Math.imul(sample, 1664525) + 1013904223) >>> 0;
  return min + (sample % (max - min + 1));
});

const list: SkillsWorkshopListResult = {
  agentId: "research",
  mode: "propose",
  root: "/synthetic/workshop",
  skills: ["meeting-notes", "weekly-summary"].map((name) => ({
    name,
    description: "Summarize project updates.",
    updatedAtMs: 1,
    sizeBytes: 27,
    files: ["SKILL.md"],
  })),
  archived: [],
  drafts: [],
};

it.each(widths)(
  `fills the Workshop content width for empty lists at %i px (seed ${seed})`,
  async (width) => {
    await page.viewport(width, 900);
    const replies = {
      "skills.workshop.list": list,
      "skills.workshop.changes": { changes: [] },
      "skills.workshop.read": { content: "Summarize the meeting notes.", files: ["SKILL.md"] },
    };
    const request = vi.fn(async (method: keyof typeof replies) => replies[method]);
    const mounted = mountSolid(() => <SkillWorkshopPage />, {
      wrapper: createSolidApplicationContextProvider(
        createContext(request, {
          runtimeConfig: createRuntimeConfigStub({
            sourceConfig: {
              plugins: {
                entries: { "skill-workshop": { config: { autonomous: { mode: "propose" } } } },
              },
            },
          }),
        }),
      ).wrapper,
    });
    try {
      for (const [tab, message] of [
        ["Archived 0", "No archived skills yet."],
        ["Drafts 0", /^No drafts yet\./],
      ] as const) {
        (await waitForSolid(() => mounted.getByRole("button", { name: tab }))).click();
        const notice = await waitForSolid(() => mounted.getByText(message));
        const empty = notice.closest(".settings-empty")!;
        const workspace = empty.closest(".settings-page")!;
        const bounds = workspace.getBoundingClientRect();
        const css = getComputedStyle(workspace);
        const box = empty.getBoundingClientRect();
        const leftInset = box.left - bounds.left - Number.parseFloat(css.paddingLeft);
        const rightInset = bounds.right - Number.parseFloat(css.paddingRight) - box.right;
        // Allow normal queue padding and mobile gutters, not a spare detail column.
        expect
          .soft(
            Math.max(Math.abs(leftInset), Math.abs(rightInset)),
            `${tab} empty-state insets: ${leftInset}, ${rightInset}`,
          )
          .toBeLessThanOrEqual(8);
      }
    } finally {
      mounted.unmount();
    }
  },
);
