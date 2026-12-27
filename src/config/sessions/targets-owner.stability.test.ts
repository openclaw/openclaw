import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  resolveAgentSessionStoreTargetsSync,
  selectConfiguredAgentDatabaseOwner,
} from "./targets.js";

const database = path.resolve("/tmp/openclaw-freeze/one.sqlite");
const target = (agentId: string, pathname = database) => ({ agentId, path: pathname });

describe("freeze: agent database owner selection", () => {
  it("prefers the single configured owner over the registered one (holds steady)", () => {
    expect(selectConfiguredAgentDatabaseOwner([target("a")], database, "old")).toBe("a");
  });

  it("names no owner when two configured agents share the database (holds steady)", () => {
    expect(
      selectConfiguredAgentDatabaseOwner([target("a"), target("b")], database, "a"),
    ).toBeUndefined();
  });

  it("falls back to a former agent recorded in the registry (holds steady)", () => {
    const other = path.resolve("/tmp/openclaw-freeze/two.sqlite");
    expect(selectConfiguredAgentDatabaseOwner([target("a", other)], database, "old")).toBe("old");
  });

  it("does not give a second database to a configured agent from the registry (holds steady)", () => {
    const other = path.resolve("/tmp/openclaw-freeze/two.sqlite");
    expect(selectConfiguredAgentDatabaseOwner([target("a", other)], database, "a")).toBeUndefined();
  });

  it.each(["Old", "../old", "", undefined])(
    "rejects the registered owner %j (holds steady)",
    (owner) => {
      expect(selectConfiguredAgentDatabaseOwner([], database, owner)).toBeUndefined();
    },
  );

  it.each(["../escape", "", "a/b"])(
    "resolves no session stores for agent id %j (holds steady)",
    (agentId) => {
      expect(resolveAgentSessionStoreTargetsSync({}, agentId)).toEqual([]);
    },
  );
});
