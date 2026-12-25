import { assert, describe, expect, it } from "vitest";
import { validateConfigObjectRaw } from "./validation-core.js";

function issues(config: unknown) {
  const result = validateConfigObjectRaw(config);
  assert(!result.ok, "expected invalid config");
  return result.issues;
}

function issueAt(config: unknown, path: string) {
  const issue = issues(config).find((entry) => entry.path === path);
  assert(issue, "expected validation issue at " + path);
  return issue;
}

describe("memory.search.query.rankingProfile validation", () => {
  it("accepts both documented values at the shared scope", () => {
    for (const rankingProfile of ["current", "lexical-priority"]) {
      const result = validateConfigObjectRaw({
        memory: { search: { query: { rankingProfile } } },
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  });

  it("accepts both documented values at the per-agent scope", () => {
    for (const rankingProfile of ["current", "lexical-priority"]) {
      const result = validateConfigObjectRaw({
        agents: {
          entries: { main: { memory: { search: { query: { rankingProfile } } } } },
        },
      });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  });

  it("rejects an invalid value at the shared scope with the full key path", () => {
    const issue = issueAt(
      { memory: { search: { query: { rankingProfile: "legacy" } } } },
      "memory.search.query.rankingProfile",
    );
    expect(issue.message).toContain("current");
    expect(issue.message).toContain("lexical-priority");
    expect(issue.allowedValues).toEqual(["current", "lexical-priority"]);
  });

  it("rejects an invalid value at the per-agent scope with the full key path", () => {
    const issue = issueAt(
      {
        agents: {
          entries: {
            main: { memory: { search: { query: { rankingProfile: "legacy" } } } },
          },
        },
      },
      "agents.entries.main.memory.search.query.rankingProfile",
    );
    expect(issue.message).toContain("current");
    expect(issue.message).toContain("lexical-priority");
    expect(issue.allowedValues).toEqual(["current", "lexical-priority"]);
  });
});
