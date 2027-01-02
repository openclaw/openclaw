import { setTimeout } from "node:timers/promises";
import {
  createCapturedPluginRegistration,
  createPluginRuntimeMock,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import type { ResearchRequest } from "./contract.js";
import type { ResearchMemo } from "./jobs.js";
import { executePortableResearch } from "./portable-tool.js";

function fixture(direct = false, questions = ["river length"]) {
  const runtime = createPluginRuntimeMock();
  const complete = vi.mocked(runtime.llm.complete);
  const responses = [
    { questions },
    {
      findings: [
        {
          statement: "The river is 12 km long.",
          evidence: [{ sourceId: "S1", quote: "The measured river length is 12 km." }],
        },
      ],
      gaps: [],
      queries: [],
    },
    {
      verdicts: [
        { index: 0, verdict: "supported", reason: "The cited passage states the measured length." },
      ],
      unanswered: [],
    },
  ];
  complete.mockImplementation(async () => ({
    text: JSON.stringify(responses.shift()),
    provider: "example",
    model: "research-model",
    agentId: "main",
    usage: { totalTokens: 30 },
    execution: direct
      ? { mode: "direct-provider", owner: { kind: "provider", id: "example" } }
      : { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "codex" } },
    audit: { caller: { kind: "plugin", id: "deep-research" } },
  }));
  const request = vi.mocked(runtime.gateway.request);
  request.mockResolvedValueOnce({
    ok: true,
    output: { details: { results: [{ url: "https://example.org/river", title: "River" }] } },
  });
  request.mockResolvedValueOnce({
    ok: true,
    output: {
      details: { url: "https://example.org/river", text: "The measured river length is 12 km." },
    },
  });
  const api = { ...createCapturedPluginRegistration({ id: "deep-research" }).api, runtime };
  const current = vi.fn();
  const context = {
    sessionKey: "agent:main:research-fixture",
    sessionId: "generation-1",
    agentId: "main",
    assertInvocationCurrent: current,
  };
  const tool = {
    execute: (_id: string, input: ResearchRequest) => executePortableResearch(api, context, input),
  };
  return { tool, complete, request, current, api, context };
}

describe("deep research tool", () => {
  it.each([false, true])(
    "preserves fetched evidence time across receipt replay (legacy: %s)",
    async (legacy) => {
      const { api, context, complete, request } = fixture();
      const receipts = new Map<string, unknown>();
      const memo: ResearchMemo = async <T>(key: string, work: () => Promise<T>) => {
        if (!receipts.has(key)) {
          receipts.set(key, await work());
        }
        return receipts.get(key) as T;
      };
      const input = { question: "How long is the river?" };
      const first = await executePortableResearch(api, context, input, undefined, undefined, memo);
      expect(first.sources[0]?.retrievedAt).toEqual(expect.any(String));
      if (legacy) {
        for (const [key, value] of receipts) {
          if (key.startsWith("web_fetch:")) {
            const { retrievedAt: _time, ...original } = value as Record<string, unknown>;
            receipts.set(key, original);
          }
        }
      }
      await setTimeout(5);
      const second = await executePortableResearch(api, context, input, undefined, undefined, memo);
      expect(second.sources[0]?.retrievedAt).toBe(
        legacy ? undefined : first.sources[0]?.retrievedAt,
      );
      expect(second.sources[0]?.fingerprint).toBe(first.sources[0]?.fingerprint);
      expect(complete).toHaveBeenCalledTimes(3);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("uses the selected isolated runtime and policy-checked tools in the originating session", async () => {
    const { tool, complete, request } = fixture();
    const output = await tool.execute("call-1", {
      question: "How long is the river?",
      budget: { durationMs: 60_000 },
    });
    expect(output).toMatchObject({
      status: "completed",
      route: {
        model: "example/research-model",
        runtime: "isolated-agent-runtime",
        owner: { kind: "harness", id: "codex" },
      },
    });
    expect(complete.mock.calls).toHaveLength(3);
    for (const [input] of complete.mock.calls) {
      expect(input.execution).toEqual({ mode: "isolated-agent-runtime", timeoutMs: 60_000 });
    }
    expect(request).toHaveBeenNthCalledWith(
      1,
      "tools.invoke",
      {
        name: "web_search",
        args: { query: "river length", count: 5 },
        sessionKey: "agent:main:research-fixture",
        agentId: "main",
      },
      { signal: expect.any(AbortSignal) },
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "tools.invoke",
      {
        name: "web_fetch",
        args: { url: "https://example.org/river", extractMode: "text", maxChars: 12_000 },
        sessionKey: "agent:main:research-fixture",
        agentId: "main",
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("preserves the explicit OAuth-only direct contract without a native billing fallback", async () => {
    const { tool, complete } = fixture(true);
    const output = await tool.execute("oauth-only", {
      question: "How long is the river?",
      requiredAuthMode: "oauth",
    });
    expect(output.route).toEqual({
      model: "example/research-model",
      runtime: "direct-provider",
      owner: { kind: "provider", id: "example" },
    });
    expect(
      complete.mock.calls.every(
        ([input]) => input.execution === undefined && input.requiredAuthMode === "oauth",
      ),
    ).toBe(true);
  });

  it("reports no observed route and never retries directly when native execution refuses", async () => {
    const { tool, complete, request } = fixture();
    complete.mockRejectedValue(new Error("native runtime unavailable"));
    const output = await tool.execute("refused-native", { question: "How long is the river?" });
    expect(output.status).toBe("partial");
    expect(output.route.runtime).toBe("unobserved");
    expect(complete).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["forbidden", "Check your search settings"],
    ["requires_approval", "Web search needs approval"],
  ])("stops searching without charging refused queries (%s)", async (code, reason) => {
    const { tool, request } = fixture(false, ["river length", "river basin"]);
    request.mockReset().mockResolvedValue({ ok: false, error: { code } });
    const output = await tool.execute("refused", { question: "Describe the river." });
    expect(request).toHaveBeenCalledTimes(1);
    expect(output.usage).toMatchObject({
      searches: 0,
      modelCalls: 1,
      reportedTokens: 30,
      tokensComplete: true,
    });
    expect(output.gaps).toContainEqual(expect.stringContaining(reason));
  });

  it.each([
    { retryable: true, searches: 1, calls: 1 },
    { retryable: true, searches: 6, calls: 2 },
    { retryable: false, searches: 6, calls: 1 },
  ])(
    "bounds search recovery to $calls calls (retryable=$retryable, budget=$searches)",
    async ({ retryable, searches, calls }) => {
      const { tool, request } = fixture();
      request.mockReset().mockResolvedValue({
        ok: true,
        output: { details: { kind: "error", error: "provider_error" }, metadata: { retryable } },
      });
      const result = await tool.execute("search", {
        question: "River length",
        budget: { searches },
      });
      expect(request).toHaveBeenCalledTimes(calls);
      expect(result.usage.searches).toBe(calls);
      expect(result.status).toBe("partial");
      expect(result.gaps.filter((gap) => gap === "Search unavailable: river length")).toHaveLength(
        1,
      );
    },
  );

  it("retains the failed query when the deadline interrupts its retry", async () => {
    const { tool, request } = fixture();
    const deadline = new AbortController();
    using _ = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    request
      .mockReset()
      .mockResolvedValueOnce({
        ok: true,
        output: {
          details: { kind: "error", error: "provider_error" },
          metadata: { retryable: true },
        },
      })
      .mockImplementationOnce(async () => {
        deadline.abort();
        return { ok: true, output: { details: { results: [] } } };
      });
    const result = await tool.execute("search", { question: "River length" });
    expect(result.status).toBe("partial");
    expect(result.gaps).toContain("Research deadline reached.");
    expect(result.report).toContain("Search unavailable: river length");
  });

  it("does not fetch or publish when authority is revoked during search", async () => {
    const { tool, request, current } = fixture();
    request.mockReset();
    request.mockImplementationOnce(async () => {
      current.mockImplementation(() => {
        throw new Error("revoked");
      });
      return { ok: true, output: { details: { results: [{ url: "https://example.org/river" }] } } };
    });
    await expect(tool.execute("call-1", { question: "River length" })).rejects.toThrow("revoked");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
