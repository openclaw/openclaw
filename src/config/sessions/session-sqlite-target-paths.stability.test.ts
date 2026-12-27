import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseSqliteTargetSuffixIndex,
  resolveAgentIdFromSqliteDatabasePath,
  resolveConcreteSessionStorePath,
  resolveUnsuffixedSqliteTargetFromSessionStorePath as target,
} from "./session-sqlite-target-paths.js";

const root = path.resolve("/tmp/openclaw-freeze");
const at = (...parts: string[]) => path.join(root, ...parts);

describe("freeze: where a legacy sessions.json keeps its database", () => {
  it("maps the standard layout to the agent database of that folder (holds steady)", () => {
    expect(target(at("agents", "Old", "sessions", "sessions.json"))).toEqual({
      agentId: "old",
      path: at("agents", "Old", "agent", "openclaw-agent.sqlite"),
    });
  });

  it.each([
    [at("custom", "sessions.json"), at("custom", "openclaw-agent.sqlite")],
    [
      at("x", "old", "sessions", "sessions.json"),
      at("x", "old", "sessions", "openclaw-agent.sqlite"),
    ],
    [at("custom", "team.json"), at("custom", "team.sqlite")],
  ])(
    "keeps the database beside %s with no owner from the path (holds steady)",
    (store, database) => {
      expect(target(store)).toEqual({ path: database });
    },
  );

  it("treats a bare sqlite path outside the layout as shared (holds steady)", () => {
    expect(target(at("one.sqlite"))).toEqual({ path: at("one.sqlite"), shared: true });
  });

  it.each([undefined, "", "  ", "(multiple)", "/a/{agentId}/sessions.json"])(
    "has no concrete store for %j (holds steady)",
    (value) => {
      expect(resolveConcreteSessionStorePath(value)).toBeUndefined();
    },
  );

  it.each([
    ["p.sqlite", 1],
    ["p.2.sqlite", 2],
    ["p.1.sqlite", undefined],
    ["p.02.sqlite", undefined],
    ["p.x.sqlite", undefined],
  ])("reads the suffix of %s as %s (holds steady)", (name, index) => {
    expect(parseSqliteTargetSuffixIndex(name, "p")).toBe(index);
  });

  it("names no owner for a database outside an agents folder (holds steady)", () => {
    expect(
      resolveAgentIdFromSqliteDatabasePath(at("old", "agent", "openclaw-agent.sqlite")),
    ).toBeUndefined();
  });
});
