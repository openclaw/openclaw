import { describe, expect, it } from "vitest";
import { resolveSessionBoundaryPromptCacheKey } from "./session-boundary-prompt-cache-key.js";

const scope = {
  api: "openai-responses",
  agentId: "main",
  provider: "openai",
  modelId: "gpt-6.2-sol",
  baseUrl: "https://api.openai.com/v1",
  authProfileId: "openai:default",
};

describe("resolveSessionBoundaryPromptCacheKey", () => {
  it("separates every scope input and fits OpenAI's key limit", () => {
    const keys = [
      scope,
      { ...scope, agentId: "work" },
      { ...scope, provider: "azure" },
      { ...scope, api: "openai-chatgpt-responses" },
      { ...scope, baseUrl: "https://proxy.example/v1" },
      { ...scope, modelId: "gpt-6-astra" },
      { ...scope, authProfileId: "openai:work" },
      { ...scope, authProfileId: undefined },
    ].map(resolveSessionBoundaryPromptCacheKey);

    expect(new Set(keys).size).toBe(keys.length);
    expect(keys[0]).toBe(resolveSessionBoundaryPromptCacheKey({ ...scope }));
    for (const key of keys) {
      expect(key).toMatch(/^openclaw-[0-9a-f]{32}$/);
    }
  });

  it("isolates materialized wire targets without invalidating ordinary keys", () => {
    const selected = resolveSessionBoundaryPromptCacheKey(scope);
    const routed = (wireModelId: string, promptCacheKey?: string) =>
      resolveSessionBoundaryPromptCacheKey({ ...scope, wireModelId, promptCacheKey });
    expect(routed(scope.modelId)).toBe(selected);
    expect(routed("wire-a")).not.toBe(selected);
    expect(routed("wire-a")).not.toBe(routed("wire-b"));
    expect(routed("wire-b")).toBe(routed("wire-b"));
    expect(routed("wire-b", "caller")).toBe("caller");
  });

  it("preserves an explicit caller cache key", () => {
    expect(resolveSessionBoundaryPromptCacheKey({ ...scope, promptCacheKey: "caller-key" })).toBe(
      "caller-key",
    );
  });

  it("separates interleaved conversation-affine requests without exposing session IDs", () => {
    const route = { ...scope, api: "openai-completions" };
    const key = (sessionId: string, promptCacheKey?: string) =>
      resolveSessionBoundaryPromptCacheKey({
        ...route,
        sessionId,
        promptCacheKey,
        promptCacheKeyScope: "session",
      });
    const first = key("private-session-a");
    expect(first).toMatch(/^openclaw-[0-9a-f]{32}$/);
    expect(key("private-session-b")).not.toBe(first);
    expect(key("private-session-a")).toBe(first);
    expect(key("private-session-b", "explicit")).toBe("explicit");
    expect(resolveSessionBoundaryPromptCacheKey({ ...route, sessionId: "private-session-a" })).toBe(
      resolveSessionBoundaryPromptCacheKey(route),
    );
    expect(key("wire-a")).not.toBe(
      resolveSessionBoundaryPromptCacheKey({ ...route, wireModelId: "wire-a" }),
    );
  });

  it("rotates only derived session hints on a same-ID conversation reset", () => {
    const key = (lifecycleRevision: string, promptCacheKey?: string, scoped = true) =>
      resolveSessionBoundaryPromptCacheKey({
        ...scope,
        sessionId: "retained",
        lifecycleRevision,
        promptCacheKeyScope: scoped ? "session" : undefined,
        promptCacheKey,
      });
    expect(key("before")).not.toBe(key("after"));
    expect(key("after")).toBe(key("after"));
    expect(key("after", "explicit")).toBe("explicit");
    expect(key("before", undefined, false)).toBe(key("after", undefined, false));
  });

  it("sends no derived key to non-OpenAI APIs", () => {
    expect(
      resolveSessionBoundaryPromptCacheKey({ ...scope, api: "anthropic-messages" }),
    ).toBeUndefined();
  });
});
