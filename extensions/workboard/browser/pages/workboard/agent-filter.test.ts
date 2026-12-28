import { describe, expect, it } from "vitest";
import type { AgentsListResult } from "../../api/types.ts";
import {
  buildAgentFilterOptions,
  buildAssignableAgentPickerOptions,
  buildScopeAgentOptions,
} from "./agent-filter.ts";

const agentsList: AgentsListResult = {
  defaultId: "main",
  mainKey: "main",
  scope: "per-sender",
  agents: [
    { id: "main", name: "Main" },
    { id: "ordinary-looking-id", kind: "system", name: "System" },
    { id: "research", name: "Research" },
  ],
};

describe("workboard agent options", () => {
  it("identifies same-name assignees without counting the default shortcut twice", () => {
    const roster = {
      defaultId: "main",
      agents: [
        { id: "main", name: "Morgan" },
        { id: "editor", name: "Riley" },
        { id: "reviewer", identity: { name: "Riley" } },
        { id: "producer", name: "Riley (editor)" },
      ],
    };
    const options = buildAssignableAgentPickerOptions(roster, "reviewer");
    expect(options.map(({ value, label }) => [value, label])).toEqual([
      ["", "Morgan"],
      ["main", "Morgan"],
      ["editor", "Riley (editor)"],
      ["reviewer", "Riley (reviewer)"],
      ["producer", "Riley (editor) (producer)"],
    ]);
  });

  it("resolves normalized choices against the first exact raw row, including system rows", () => {
    const first = { id: "writer", kind: "system", name: "First" } as const;
    const roster = {
      defaultId: "main",
      agents: [
        { id: " writer ", name: "Padded" },
        first,
        { id: "writer", name: "Last" },
        { id: " reader ", name: "Reader" },
      ],
    };
    const options = buildAssignableAgentPickerOptions(roster, "writer", "writer");
    expect(options.map((option) => option.value)).toEqual(["", "writer", "reader"]);
    expect(options[0]).toMatchObject({ label: "First", badge: "Default" });
    expect(options[0]?.agent).toBe(first);
    expect(options[1]?.agent).toBe(first);
    expect(options[2]).toMatchObject({ label: "Reader", agent: { id: "reader" } });
  });

  it("keeps the bot option without a default, including an exact empty-ID label", () => {
    const roster = { defaultId: "", agents: [{ id: "", name: "Empty" }] };
    expect(buildAssignableAgentPickerOptions(roster, "")).toEqual([
      { value: "", label: "Empty", icon: "bot", agent: undefined, badge: undefined },
    ]);
    expect(buildAssignableAgentPickerOptions(null, "")[0]).toMatchObject({ icon: "bot" });
  });

  it("reads roster IDs only linearly while resolving every assignment", () => {
    let reads = 0;
    const agents = Array.from({ length: 100 }, (_, index) => ({
      get id() {
        reads += 1;
        return `agent-${index}`;
      },
    }));
    const options = buildAssignableAgentPickerOptions({ defaultId: "agent-0", agents }, "");
    expect(options).toHaveLength(agents.length + 1);
    expect(options.at(-1)?.agent).toBe(agents.at(-1));
    expect(reads).toBeLessThanOrEqual(8 * agents.length);
  });

  it.each([
    { roster: null, label: "writer" },
    { roster: agentsList, label: "writer (not configured)" },
    {
      roster: { ...agentsList, agents: [...agentsList.agents, { id: "writer", name: "Writer" }] },
      label: "Writer",
    },
  ])("retains the current assignment as $label", ({ roster, label }) => {
    const options = buildAssignableAgentPickerOptions(roster, "writer", "main");
    expect(options.find((option) => option.value === "writer")).toMatchObject({
      label,
      agent: { id: "writer" },
    });
    expect(options[0]).toMatchObject({ value: "", badge: "Default", agent: { id: "main" } });
  });
  it("keeps full names and IDs for same-name agents with long predicate IDs", () => {
    const prefix = "w".repeat(63);
    const roster = {
      defaultId: "main",
      agents: [
        { id: "main", name: "Operations reconciliation" },
        { id: `${prefix}a`, name: "Operations reconciliation" },
        { id: `${prefix}b`, name: "Operations reconciliation" },
      ],
    };
    const scope = buildScopeAgentOptions(roster).map(({ value, label }) => `${value}=${label}`);
    expect(scope).toEqual([
      `main=Operations reconciliation (main)`,
      `${prefix}a=Operations reconciliation (${prefix}a)`,
      `${prefix}b=Operations reconciliation (${prefix}b)`,
    ]);
    const assignable = buildAssignableAgentPickerOptions(roster, `${prefix}a`)
      .filter((option) => option.value)
      .map(({ value, label }) => `${value}=${label}`);
    expect(assignable).toEqual(scope);
  });

  it("excludes system agents from assignment but retains diagnostic filtering", () => {
    expect(buildAssignableAgentPickerOptions(agentsList, "").map((option) => option.value)).toEqual(
      ["", "main", "research"],
    );
    expect(
      buildAssignableAgentPickerOptions(agentsList, "ordinary-looking-id").map(
        (option) => option.value,
      ),
    ).toEqual(["", "main", "research"]);
    expect(buildAgentFilterOptions(agentsList, []).map((option) => option.id)).toContain(
      "ordinary-looking-id",
    );
  });
});
