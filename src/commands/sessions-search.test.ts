import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  firstWrittenJsonArg,
  getMockCallOutput,
  spyRuntimeJson,
  spyRuntimeLogs,
} from "../cli/test-runtime-capture.js";
import { createNonExitingRuntimeEnv } from "../test-utils/plugin-runtime-env.js";
import {
  formatSessionsSearchOutput,
  resolveSessionsSearchParams,
  SESSION_SEARCH_DEFAULT_LIMIT,
  SESSION_SEARCH_MAX_LIMIT,
  sessionsSearchCommand,
  sessionsSearchIndexingNotice,
  type SessionsSearchResult,
} from "./sessions-search.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
}));

vi.mock("../cli/gateway-rpc.js", () => ({
  callGatewayFromCliWithTransport: mocks.callGateway,
}));

beforeEach(() => {
  mocks.callGateway.mockReset();
});

function hit(overrides: Partial<SessionsSearchResult["results"][number]> = {}) {
  return {
    sessionKey: "agent:main:incident",
    sessionId: "sess-1",
    messageId: "msg-1",
    role: "user" as const,
    timestamp: Date.parse("2026-12-10T09:00:00.000Z"),
    snippet: "the deploy failed after the migration",
    score: 1.5,
    ...overrides,
  };
}

describe("resolveSessionsSearchParams", () => {
  it("trims the query and applies the default limit", () => {
    expect(resolveSessionsSearchParams({ query: "  deploy failed  " })).toEqual({
      query: "deploy failed",
      limit: SESSION_SEARCH_DEFAULT_LIMIT,
    });
  });

  it("rejects a blank query", () => {
    expect(() => resolveSessionsSearchParams({ query: "   " })).toThrow(/search query is required/);
    expect(() => resolveSessionsSearchParams({})).toThrow(/search query is required/);
  });

  it("rejects a blank --agent", () => {
    expect(() => resolveSessionsSearchParams({ query: "x", agent: "  " })).toThrow(
      /--agent must not be blank/,
    );
  });

  it("clamps the limit to the schema ceiling", () => {
    expect(resolveSessionsSearchParams({ query: "x", limit: "5" }).limit).toBe(5);
    expect(resolveSessionsSearchParams({ query: "x", limit: 999 }).limit).toBe(
      SESSION_SEARCH_MAX_LIMIT,
    );
  });

  it("rejects non-positive and non-numeric limits", () => {
    expect(() => resolveSessionsSearchParams({ query: "x", limit: "0" })).toThrow(/--limit/);
    expect(() => resolveSessionsSearchParams({ query: "x", limit: "abc" })).toThrow(/--limit/);
  });

  it("splits comma lists and repeated --session flags", () => {
    expect(
      resolveSessionsSearchParams({
        query: "x",
        session: ["agent:main:a,agent:main:b", "agent:work:c"],
      }).sessionKeys,
    ).toEqual(["agent:main:a", "agent:main:b", "agent:work:c"]);
  });

  it("drops an empty --session flag instead of forwarding it", () => {
    expect(resolveSessionsSearchParams({ query: "x", session: ["  "] }).sessionKeys).toBe(
      undefined,
    );
  });

  it("caps --session at the schema maximum", () => {
    const tooMany = Array.from({ length: 201 }, (_, index) => `agent:main:s${index}`);
    expect(() => resolveSessionsSearchParams({ query: "x", session: tooMany })).toThrow(
      /at most 200 keys/,
    );
  });

  it("forwards agent and session scope when provided", () => {
    expect(
      resolveSessionsSearchParams({
        query: "retry",
        agent: " work ",
        session: ["agent:work:ci"],
        limit: "3",
      }),
    ).toEqual({
      query: "retry",
      agentId: "work",
      sessionKeys: ["agent:work:ci"],
      limit: 3,
    });
  });
});

describe("formatSessionsSearchOutput", () => {
  const now = Date.parse("2026-12-10T10:00:00.000Z");

  it("reports an empty result set", () => {
    expect(formatSessionsSearchOutput({ results: [] }, { query: "deploy", now })).toEqual([
      expect.stringContaining('No transcript matches for "deploy"'),
    ]);
  });

  it("renders one block per hit with role and session key", () => {
    const lines = formatSessionsSearchOutput(
      {
        results: [hit(), hit({ messageId: "msg-2", role: "assistant", snippet: "retry done" })],
      },
      { query: "deploy", now },
    );
    expect(lines[0]).toContain('Transcript matches for "deploy" (2 matches)');
    const rendered = lines.join("\n");
    expect(rendered).toContain("agent:main:incident");
    expect(rendered).toContain("user");
    expect(rendered).toContain("assistant");
    expect(rendered).toContain("the deploy failed after the migration");
    expect(rendered).toContain("retry done");
  });

  it("collapses newlines and strips control characters from snippets", () => {
    const lines = formatSessionsSearchOutput(
      { results: [hit({ snippet: "line1\nline2\u001b[31mred" })] },
      { query: "line", now },
    );
    const snippetLine = lines[2];
    expect(snippetLine).not.toContain("\n");
    expect(snippetLine).toContain("line1 line2");
  });

  it("marks truncated result sets", () => {
    const lines = formatSessionsSearchOutput(
      { results: [hit()], truncated: true },
      { query: "deploy", now },
    );
    expect(lines[0]).toContain("1 match, truncated");
  });

  it("keeps the indexing warning out of the stdout render", () => {
    const lines = formatSessionsSearchOutput(
      { results: [], indexing: true },
      { query: "deploy", now },
    );
    expect(lines.join("\n")).not.toContain("indexing is in progress");
  });
});

describe("sessionsSearchIndexingNotice", () => {
  it("returns a notice only while indexing", () => {
    expect(sessionsSearchIndexingNotice({ results: [], indexing: true })).toContain(
      "indexing is in progress",
    );
    expect(sessionsSearchIndexingNotice({ results: [], indexing: false })).toBeUndefined();
    expect(sessionsSearchIndexingNotice({ results: [] })).toBeUndefined();
  });
});

describe("sessionsSearchCommand", () => {
  it("calls sessions.search with the normalized params", async () => {
    const runtime = createNonExitingRuntimeEnv();
    const log = spyRuntimeLogs(runtime);
    mocks.callGateway.mockResolvedValueOnce({ results: [] });
    await sessionsSearchCommand({ query: " deploy ", limit: "2", agent: "work" }, runtime);
    expect(mocks.callGateway).toHaveBeenCalledWith("sessions.search", expect.anything(), {
      query: "deploy",
      agentId: "work",
      limit: 2,
    });
    expect(getMockCallOutput(log)).toContain('No transcript matches for "deploy"');
  });

  it("writes the indexing notice to stderr, not stdout", async () => {
    const runtime = createNonExitingRuntimeEnv();
    const log = spyRuntimeLogs(runtime);
    const error = vi.spyOn(runtime, "error");
    mocks.callGateway.mockResolvedValueOnce({ results: [], indexing: true });
    await sessionsSearchCommand({ query: "deploy" }, runtime);
    expect(getMockCallOutput(log)).not.toContain("indexing is in progress");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("indexing is in progress"));
  });

  it("prints raw JSON in --json mode", async () => {
    const runtime = createNonExitingRuntimeEnv();
    const writeJson = spyRuntimeJson(runtime);
    const payload = { results: [hit()], indexing: false };
    mocks.callGateway.mockResolvedValueOnce(payload);
    await sessionsSearchCommand({ query: "deploy", json: true }, runtime);
    expect(firstWrittenJsonArg(writeJson)).toMatchObject({ indexing: false });
  });

  it("does not call the Gateway when the query is invalid", async () => {
    const runtime = createNonExitingRuntimeEnv();
    await expect(sessionsSearchCommand({ query: " " }, runtime)).rejects.toThrow(
      /search query is required/,
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });
});
