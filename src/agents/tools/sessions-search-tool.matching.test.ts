import { describe, expect, it } from "vitest";
import { createSessionsSearchTool } from "./sessions-search-tool.js";

describe("sessions_search explicit target matching", () => {
  it.each(["agent:main:Mixed", "agent:main:matrix:channel:!AbC:example.org:thread:$Event"])(
    "preserves the exact authorized key %s",
    async (sessionKey) => {
      const hit = {
        sessionKey,
        sessionId: "target-session",
        messageId: "target-message",
        role: "assistant",
        timestamp: 100,
        snippet: "matching text",
        score: 1,
      };
      const tool = createSessionsSearchTool({
        agentSessionKey: sessionKey,
        config: {
          agents: { entries: { main: {} } },
          tools: { sessions: { visibility: "self" } },
        },
        callGateway: async <T>(request: { method: string }): Promise<T> => {
          expect(request.method).toBe("sessions.search");
          return { results: [hit, { ...hit, sessionKey: sessionKey.toLowerCase() }] } as T;
        },
      });
      const result = await tool.execute("exact-target", { query: "text" });
      expect(result.details).toEqual({ results: [hit] });
    },
  );

  it("lists other forks of one message without exposing incognito sessions", async () => {
    const hit = {
      sessionKey: "agent:main:main",
      sessionId: "source",
      messageId: "shared-message",
      role: "assistant",
      timestamp: 100,
      snippet: "matching text",
      score: 1,
    };
    const visible = { sessionKey: "agent:main:side", sessionId: "side" };
    const tool = createSessionsSearchTool({
      agentSessionKey: "agent:main:main",
      config: {
        agents: { entries: { main: {} } },
        tools: { sessions: { visibility: "all" } },
      },
      callGateway: async <T>(): Promise<T> =>
        ({
          results: [
            {
              ...hit,
              otherForks: [
                visible,
                { sessionKey: "agent:main:dashboard:incognito-private", sessionId: "private" },
              ],
            },
          ],
        }) as T,
    });
    const result = await tool.execute("grouped", { query: "text" });
    expect(result.details).toMatchObject({
      results: [{ messageId: "shared-message", otherForks: [visible] }],
    });
    expect(JSON.stringify(result.details)).not.toContain("private");
  });
});
