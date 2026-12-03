import { describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { SESSION_SEARCH_SCOPE } from "./session-requests.ts";
import {
  RELATED_SESSION_RESULT_LIMIT,
  searchVisibleSessionsSemantic,
  searchVisibleSessionTranscripts,
  selectRelatedSessionHits,
  type VisibleSessionSemanticSearchResult,
} from "./transcript-search.ts";

const row = (key: string): GatewaySessionRow => ({ key, kind: "direct", sessionId: key });
const hit = (sessionKey: string, score: number, snippet = `about ${sessionKey}`) => ({
  sessionKey,
  sessionId: sessionKey,
  snippet,
  score,
});

describe("searchVisibleSessionsSemantic", () => {
  it("sends the literal search scope in semantic mode", async () => {
    const request = vi.fn(async () => ({ results: [], semanticResults: [], semantic: "ok" }));
    const client = createTestGatewayClient(request);
    const listOptions = { ...SESSION_SEARCH_SCOPE, source: "command-palette", limit: 10 };

    await searchVisibleSessionTranscripts({ client, query: "heating", listOptions });
    await searchVisibleSessionsSemantic({ client, query: "heating plan", listOptions });

    const [literal, semantic] = request.mock.calls as unknown as [
      string,
      Record<string, unknown>,
    ][];
    expect(literal).toEqual([
      "sessions.search",
      { query: "heating", limit: 25, scope: expect.any(Object) },
    ]);
    expect(semantic).toEqual([
      "sessions.search",
      { query: "heating plan", limit: 25, mode: "semantic", scope: literal![1].scope },
    ]);
    // Pagination and row enrichment never narrow the searchable roster.
    expect(semantic![1].scope).not.toHaveProperty("limit");
    expect(semantic![1].scope).not.toHaveProperty("source");
  });

  it("skips a retired request", async () => {
    const request = vi.fn();
    const result = await searchVisibleSessionsSemantic({
      client: createTestGatewayClient(request),
      query: "heating plan",
      listOptions: SESSION_SEARCH_SCOPE,
      isCurrent: () => false,
    });
    expect(request).not.toHaveBeenCalled();
    expect(selectRelatedSessionHits(result, new Set())).toEqual([]);
  });

  function connectedClient(request: Parameters<typeof createTestGatewayClient>[0]) {
    const client = createTestGatewayClient(request);
    let hello = {};
    Object.defineProperty(client, "hello", { configurable: true, get: () => hello });
    return {
      client,
      reconnect: () => {
        hello = {};
      },
    };
  }

  it("stops asking a connection whose Gateway reports semantic search disabled", async () => {
    const request = vi.fn(async () => ({ results: [], semanticResults: [], semantic: "disabled" }));
    const { client, reconnect } = connectedClient(request);
    const search = () =>
      searchVisibleSessionsSemantic({
        client,
        query: "heating",
        listOptions: SESSION_SEARCH_SCOPE,
      });

    await search();
    expect(await search()).toMatchObject({ semantic: "disabled", semanticResults: [] });
    expect(request).toHaveBeenCalledTimes(1);

    reconnect();
    await search();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("stops asking a Gateway that rejects the semantic mode parameter", async () => {
    const request = vi.fn(async () => {
      throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "invalid params" });
    });
    const { client } = connectedClient(request);
    const search = () =>
      searchVisibleSessionsSemantic({
        client,
        query: "heating",
        listOptions: SESSION_SEARCH_SCOPE,
      });

    await expect(search()).rejects.toThrow("invalid params");
    expect(await search()).toMatchObject({ semantic: "disabled" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps asking after a transient failure", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ results: [], semanticResults: [], semantic: "unavailable" })
      .mockRejectedValueOnce(new GatewayRequestError({ code: "UNAVAILABLE", message: "busy" }))
      .mockResolvedValueOnce({ results: [], semanticResults: [], semantic: "ok" });
    const { client } = connectedClient(request);
    const search = () =>
      searchVisibleSessionsSemantic({
        client,
        query: "heating",
        listOptions: SESSION_SEARCH_SCOPE,
      });

    await search();
    await expect(search()).rejects.toThrow("busy");
    expect(await search()).toMatchObject({ semantic: "ok" });
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe("selectRelatedSessionHits", () => {
  const result = (
    semantic: VisibleSessionSemanticSearchResult["semantic"],
    hits = [hit("agent:main:a", 0.4), hit("agent:main:b", 0.9)],
  ): VisibleSessionSemanticSearchResult => ({
    results: [],
    semanticResults: hits,
    semantic,
    sessions: hits.map((entry) => row(entry.sessionKey)),
  });

  it.each(["ok", "partial"] as const)("orders %s hits by score", (semantic) => {
    expect(
      selectRelatedSessionHits(result(semantic), new Set()).map((entry) => entry.row.key),
    ).toEqual(["agent:main:b", "agent:main:a"]);
  });

  it.each(["disabled", "unavailable", undefined] as const)(
    "returns nothing for %s status",
    (semantic) => {
      expect(selectRelatedSessionHits(result(semantic), new Set())).toEqual([]);
    },
  );

  it("returns nothing without a result", () => {
    expect(selectRelatedSessionHits(null, new Set())).toEqual([]);
  });

  it("keeps the best hit per visible session outside the excluded set", () => {
    const hits = [
      hit("agent:main:a", 0.5, "weaker"),
      hit("agent:main:a", 0.8, "stronger"),
      hit("agent:main:literal", 0.99),
      hit("agent:main:hidden", 0.95),
    ];
    const selected = selectRelatedSessionHits(
      {
        results: [],
        semanticResults: hits,
        semantic: "ok",
        // The hidden session has no visible row.
        sessions: [row("agent:main:a"), row("agent:main:literal")],
      },
      new Set(["agent:main:literal"]),
    );
    expect(selected.map((entry) => [entry.row.key, entry.hit.snippet])).toEqual([
      ["agent:main:a", "stronger"],
    ]);
  });

  it("limits the related sessions", () => {
    const hits = Array.from({ length: 8 }, (_, index) =>
      hit(`agent:main:${index}`, 1 - index / 10),
    );
    const selected = selectRelatedSessionHits(result("ok", hits), new Set());
    expect(selected).toHaveLength(RELATED_SESSION_RESULT_LIMIT);
    expect(selected.map((entry) => entry.row.key)).toEqual(
      hits.slice(0, RELATED_SESSION_RESULT_LIMIT).map((entry) => entry.sessionKey),
    );
  });
});
