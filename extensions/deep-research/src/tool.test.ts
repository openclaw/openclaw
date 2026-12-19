import { setTimeout } from "node:timers/promises";
import {
  createCapturedPluginRegistration,
  createPluginRuntimeMock,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import type { ResearchRequest } from "./contract.js";
import type { ResearchMemo } from "./jobs.js";
import { executePortableResearch } from "./portable-tool.js";

function fixture(
  direct = false,
  nativeWebSearch = false,
  nativeUsage: { totalTokens?: number } = { totalTokens: 30 },
) {
  const runtime = createPluginRuntimeMock();
  const complete = vi.mocked(runtime.llm.complete);
  const responses = [
    { questions: ["river length"] },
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
  complete.mockImplementation(async (input) => ({
    text: JSON.stringify(
      input.execution?.webSearch
        ? { results: [{ url: "https://assistant-only.example.test/" }] }
        : responses.shift(),
    ),
    ...(input.execution?.webSearch
      ? { webSearchResults: [{ url: "https://example.org/river", title: "River" }] }
      : {}),
    provider: "example",
    model: "research-model",
    agentId: "main",
    usage: input.execution?.webSearch ? nativeUsage : { totalTokens: 30 },
    execution: direct
      ? { mode: "direct-provider", owner: { kind: "provider", id: "example" } }
      : { mode: "isolated-agent-runtime", owner: { kind: "harness", id: "codex" } },
    audit: { caller: { kind: "plugin", id: "deep-research" } },
  }));
  const request = vi.mocked(runtime.gateway.request);
  if (!nativeWebSearch) {
    request.mockResolvedValueOnce({
      ok: true,
      output: { details: { results: [{ url: "https://example.org/river", title: "River" }] } },
    });
  }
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
    execute: (_id: string, input: ResearchRequest) =>
      executePortableResearch(
        api,
        context,
        input,
        undefined,
        undefined,
        undefined,
        undefined,
        nativeWebSearch,
      ),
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

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "keeps search separate (native: %s, missing search usage: %s)",
    async (nativeWebSearch, missingSearchUsage) => {
      const { tool, complete, request } = fixture(
        false,
        nativeWebSearch,
        missingSearchUsage ? {} : undefined,
      );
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
      expect(output.usage).toEqual({
        modelCalls: nativeWebSearch ? 4 : 3,
        searches: 1,
        fetches: 1,
        reportedTokens: nativeWebSearch && !missingSearchUsage ? 120 : 90,
        tokensComplete: !missingSearchUsage,
      });
      expect(complete.mock.calls).toHaveLength(nativeWebSearch ? 4 : 3);
      expect(complete.mock.calls.filter(([input]) => input.execution?.webSearch)).toHaveLength(
        nativeWebSearch ? 1 : 0,
      );
      for (const [input] of complete.mock.calls) {
        expect(input.execution).toEqual({
          mode: "isolated-agent-runtime",
          timeoutMs: 60_000,
          ...(input.execution?.webSearch ? { webSearch: true } : {}),
        });
      }
      if (!nativeWebSearch) {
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
      }
      expect(request).toHaveBeenNthCalledWith(
        nativeWebSearch ? 1 : 2,
        "tools.invoke",
        {
          name: "web_fetch",
          args: { url: "https://example.org/river", extractMode: "text", maxChars: 12_000 },
          sessionKey: "agent:main:research-fixture",
          agentId: "main",
        },
        { signal: expect.any(AbortSignal) },
      );
    },
  );

  it("counts native search against the model budget before another paid call", async () => {
    const { tool, complete } = fixture(false, true);
    const output = await tool.execute("budget", {
      question: "How long is the river?",
      budget: { modelCalls: 3 },
    });
    expect(output.status).toBe("partial");
    expect(output.gaps).toContain("modelCalls budget exhausted");
    expect(output.usage).toMatchObject({ modelCalls: 3, reportedTokens: 90 });
    expect(complete).toHaveBeenCalledTimes(3);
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
