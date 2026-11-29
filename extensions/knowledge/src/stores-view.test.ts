/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import type { Snapshot } from "./store-entries.js";
import { storeBar } from "./stores-view.js";

it("distinguishes same-named agents without changing which store is selected", () => {
  const agents = [
    { id: "desk-east", name: "Desk" },
    { id: "desk-west", name: "Desk" },
    { id: "field", name: "Field notes" },
    { id: "archive", name: "archive" },
  ];
  const snapshot: Snapshot = {
    agents: agents.map((agent) => ({ ...agent, supported: true })),
    defaultAgent: "field",
    stores: [],
    issues: [],
    revision: "a".repeat(64),
    grants: { entries: [], revision: "b".repeat(64) },
    canChange: false,
  };
  const select = vi.fn();
  const picker = storeBar(
    snapshot,
    "desk-east",
    (id) => agents.find((agent) => agent.id === id)!.name,
    select,
    vi.fn(),
  ).querySelector("select")!;
  expect([...picker.options].map((option) => option.label)).toEqual([
    "Desk (desk-east)",
    "Desk (desk-west)",
    "Field notes",
    "archive",
  ]);
  expect(picker.selectedOptions[0]?.label).toBe("Desk (desk-east)");
  picker.selectedIndex = 1;
  picker.dispatchEvent(new Event("change"));
  expect(select).toHaveBeenCalledExactlyOnceWith("desk-west");
});
