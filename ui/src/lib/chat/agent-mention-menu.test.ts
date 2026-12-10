// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { GatewayAgentRow } from "../../api/types.ts";
import { rankAgentMentions } from "./agent-mention-menu.ts";

const agent = (id: string, extra: Partial<GatewayAgentRow> = {}) =>
  ({ id, ...extra }) as GatewayAgentRow;
const roster = [
  agent("scyphazoan", { name: "Jelly", identity: { emoji: "🪼" } }),
  agent("designer", { name: "Designer", identity: { avatarUrl: "/avatar/designer?v=3" } }),
  agent("design-review", { name: "Reviewer" }),
  agent("main"),
  agent("ops", { status: "degraded" }),
  agent("system-helper", { kind: "system" }),
  agent("research", { name: "Deep Designer" }),
];
const ids = (query: string, options?: Parameters<typeof rankAgentMentions>[2]) =>
  rankAgentMentions(roster, query, options).map((row) => row.id);

describe("rankAgentMentions", () => {
  it("lists ordinary healthy agents by name for an empty query", () => {
    expect(ids("")).toEqual(["research", "designer", "scyphazoan", "main", "design-review"]);
  });

  it("ranks id prefix, then name prefix, then substring", () => {
    expect(ids("des")).toEqual(["designer", "design-review", "research"]);
    expect(ids("jel")).toEqual(["scyphazoan"]);
    // Equal rank sorts by name: "Deep Designer" before "Designer".
    expect(ids("igner")).toEqual(["research", "designer"]);
    expect(ids("DESIGNER")).toEqual(["designer", "research"]);
  });

  it("never offers degraded, system or the session's own agent", () => {
    expect(ids("")).not.toContain("ops");
    expect(ids("")).not.toContain("system-helper");
    expect(ids("", { selfAgentId: "Main" })).not.toContain("main");
  });

  it("hides ids a plugin owns, and caps the list", () => {
    expect(ids("", { hiddenIds: new Set(["designer"]) })).not.toContain("designer");
    expect(ids("", { limit: 2 })).toHaveLength(2);
    expect(ids("", { limit: 0 })).toEqual([]);
  });

  it("carries the name and avatar a row paints", () => {
    const [row] = rankAgentMentions(roster, "designer");
    expect(row).toEqual({
      id: "designer",
      name: "Designer",
      image: "/avatar/designer?v=3",
      textAvatar: null,
    });
    expect(rankAgentMentions(roster, "scy")[0]).toMatchObject({ name: "Jelly", textAvatar: "🪼" });
  });
});
