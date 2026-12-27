import path from "node:path";
import { describe, expect, it } from "vitest";
import { planOpenClawAgentDatabasePathRepairs } from "./openclaw-agent-db-path-repair.js";

const statePath = path.resolve("/tmp/openclaw-freeze/state/openclaw.sqlite");
const row = (agentId: string, pathname: string, lastSeen = 1) => ({
  agent_id: agentId,
  path: pathname,
  schema_version: 1,
  last_seen_at: lastSeen,
  size_bytes: null,
});
const external = (name: string) => path.resolve("/tmp/openclaw-freeze-external", name);

describe("freeze: agent database path repair planning", () => {
  it.each([
    "(multiple).sqlite",
    "(multiple).main.sqlite",
    "(multiple).2.sqlite",
    "(multiple).main.3.sqlite",
  ])("flags the placeholder database name %s (holds steady)", (name) => {
    const plan = planOpenClawAgentDatabasePathRepairs(statePath, [row("main", external(name))]);
    expect(plan.pending).toBe(1);
    expect(plan.repairs[0]?.sentinel).toBe(true);
  });

  it.each(["(multiple).other.sqlite", "openclaw-agent.sqlite", "multiple.sqlite"])(
    "leaves %s registered for agent main (holds steady)",
    (name) => {
      expect(
        planOpenClawAgentDatabasePathRepairs(statePath, [row("main", external(name))]),
      ).toEqual({ repairs: [], pending: 0 });
    },
  );

  it("does not repair one database shared by two agents (holds steady)", () => {
    const shared = external("shared.sqlite");
    expect(
      planOpenClawAgentDatabasePathRepairs(statePath, [row("a", shared), row("b", shared)]).pending,
    ).toBe(0);
  });

  it("does not repair two different databases of one agent (holds steady)", () => {
    expect(
      planOpenClawAgentDatabasePathRepairs(statePath, [
        row("a", external("one.sqlite")),
        row("a", external("two.sqlite")),
      ]).pending,
    ).toBe(0);
  });
});
