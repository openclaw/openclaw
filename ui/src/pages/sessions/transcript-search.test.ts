import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";
import {
  createTranscriptSearch,
  RELATED_REVEAL_GRACE_MS,
  type TranscriptSearchState,
} from "./transcript-search.ts";

const row = (key: string): GatewaySessionRow => ({ key, kind: "direct", sessionId: key });
const literalResult = (sessionKey: string) => ({
  results: [
    {
      sessionKey,
      sessionId: sessionKey,
      messageId: "message",
      role: "user" as const,
      timestamp: 1,
      score: 1,
      snippet: "heating schedule",
    },
  ],
  sessions: [row(sessionKey)],
});
const semanticResult = (status: string, keys: string[]) => ({
  results: [],
  semantic: status,
  semanticResults: keys.map((sessionKey, index) => ({
    sessionKey,
    sessionId: sessionKey,
    snippet: `radiators in ${sessionKey}`,
    score: 1 - index / 10,
  })),
  sessions: keys.map(row),
});

function harness(request: (params: Record<string, unknown>) => unknown) {
  const send = vi.fn((_method: string, params: unknown) =>
    request(params as Record<string, unknown>),
  );
  const scope = { client: createTestGatewayClient(send) } as unknown as SessionsPageRequestScope;
  const state: TranscriptSearchState = {
    transcriptSearchQuery: "",
    transcriptSearch: null,
    transcriptRelatedSearch: null,
  };
  let current = true;
  const search = createTranscriptSearch({
    state,
    captureScope: () => scope,
    isCurrent: () => current,
    listOptions: () => ({ activeMinutes: 0 }),
  });
  return {
    send,
    state,
    search,
    retire: () => {
      current = false;
    },
  };
}

const isSemantic = (params: Record<string, unknown>) => params.mode === "semantic";

describe("transcript related sessions", () => {
  it("runs both searches over one scope and excludes sessions with literal matches", async () => {
    const { send, state, search } = harness((params) =>
      isSemantic(params)
        ? semanticResult("ok", ["agent:main:literal", "agent:main:related"])
        : literalResult("agent:main:literal"),
    );
    search.update("  heating plan ");
    await search.run();

    const [literal, semantic] = send.mock.calls.map(([, params]) => params);
    expect(literal).toEqual({ query: "heating plan", limit: 25, scope: expect.any(Object) });
    expect(semantic).toEqual({ ...(literal as object), mode: "semantic" });
    const related = await state.transcriptRelatedSearch;
    expect(related?.map((entry) => [entry.row.key, entry.hit.snippet])).toEqual([
      ["agent:main:related", "radiators in agent:main:related"],
    ]);
  });

  it("does not hold literal results for the semantic answer", async () => {
    const semantic = createDeferred<unknown>();
    const { state, search } = harness((params) =>
      isSemantic(params) ? semantic.promise : literalResult("agent:main:literal"),
    );
    search.update("heating");
    await search.run();
    await expect(state.transcriptSearch).resolves.toMatchObject({
      results: [{ sessionKey: "agent:main:literal" }],
    });
    semantic.resolve(semanticResult("ok", ["agent:main:related"]));
    await expect(state.transcriptRelatedSearch).resolves.toHaveLength(1);
  });

  it("drops a related answer that misses the reveal window after literal results", async () => {
    vi.useFakeTimers();
    try {
      const semantic = createDeferred<unknown>();
      const { state, search } = harness((params) =>
        isSemantic(params) ? semantic.promise : literalResult("agent:main:literal"),
      );
      search.update("heating");
      await search.run();
      const related = state.transcriptRelatedSearch;
      await vi.advanceTimersByTimeAsync(RELATED_REVEAL_GRACE_MS);
      semantic.resolve(semanticResult("ok", ["agent:main:related"]));
      await expect(related).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["disabled", () => semanticResult("disabled", ["agent:main:related"])],
    ["unavailable", () => semanticResult("unavailable", ["agent:main:related"])],
    [
      "rejected",
      () => Promise.reject(Object.assign(new Error("closed schema"), { code: "INVALID_REQUEST" })),
    ],
  ])("shows no related sessions when semantic search is %s", async (_status, answer) => {
    const { state, search } = harness((params) =>
      isSemantic(params) ? answer() : literalResult("agent:main:literal"),
    );
    search.update("heating");
    await search.run();
    await expect(state.transcriptRelatedSearch).resolves.toEqual([]);
  });

  it("keeps related sessions when the literal search fails", async () => {
    const { state, search } = harness((params) =>
      isSemantic(params)
        ? semanticResult("partial", ["agent:main:related"])
        : Promise.reject(new Error("literal failed")),
    );
    search.update("heating");
    await search.run();
    await expect(state.transcriptSearch).rejects.toThrow("literal failed");
    await expect(state.transcriptRelatedSearch).resolves.toHaveLength(1);
  });

  it("skips semantic search for short queries", async () => {
    const { send, state, search } = harness(() => literalResult("agent:main:literal"));
    search.update("ab");
    await search.run();
    expect(send).toHaveBeenCalledTimes(1);
    expect(state.transcriptRelatedSearch).toBeNull();
  });

  it("drops a related answer after the search is replaced or its scope retires", async () => {
    const first = createDeferred<unknown>();
    const second = createDeferred<unknown>();
    const answers = [first.promise, second.promise];
    const { state, search, retire } = harness((params) =>
      isSemantic(params) ? answers.shift() : { results: [], sessions: [] },
    );
    search.update("heating");
    await search.run();
    const stale = state.transcriptRelatedSearch;
    await search.run();
    first.resolve(semanticResult("ok", ["agent:main:older"]));
    await expect(stale).resolves.toEqual([]);
    const newer = state.transcriptRelatedSearch;
    retire();
    second.resolve(semanticResult("ok", ["agent:main:newer"]));
    await expect(newer).resolves.toEqual([]);

    search.update("other");
    expect(state.transcriptRelatedSearch).toBeNull();
  });
});
