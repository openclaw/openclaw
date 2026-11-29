/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { conversationAccessSection } from "./conversation-access-view.js";

it("distinguishes equally named grant choices and submits the chosen session key", () => {
  const north = "agent:main:slack:group:north";
  const south = "agent:main:slack:group:south";
  const garden = "agent:main:slack:group:garden";
  const unnamed = "agent:main:slack:group:orchard";
  const save = vi.fn(async () => undefined);
  const section = conversationAccessSection(
    {
      revision: "a".repeat(64),
      grants: { entries: [], revision: "a".repeat(64) },
      agents: [],
      stores: [],
      issues: [],
      canChange: true,
    },
    "main",
    "Research",
    {
      complete: true,
      rows: [
        { key: north, title: "Field team", archived: false },
        { key: south, title: "Field team", archived: false },
        { key: garden, title: "Garden club", archived: false },
        { key: north + ":thread:1", title: "Garden club", archived: false },
        { key: unnamed, title: unnamed, archived: false },
      ],
    },
    save,
  );
  const picker = section.querySelector<HTMLSelectElement>('select[aria-label="Session"]')!;
  const options = Array.from(picker.options).filter((option) => option.value);
  expect(options.map((option) => option.label)).toEqual([
    `Field team — ${north}`,
    `Field team — ${south}`,
    "Garden club",
    unnamed,
  ]);
  options[1]!.selected = true;
  picker.dispatchEvent(new Event("change"));
  section.querySelector<HTMLButtonElement>(".knowledge-grant-add button")!.click();
  expect(save).toHaveBeenCalledExactlyOnceWith(south, "read");
});
