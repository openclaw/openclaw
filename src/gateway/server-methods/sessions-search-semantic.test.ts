/** Scoped semantic session search: memory-search hits limited to the caller's visible rows. */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
import { sessionPathForSessionIdentity } from "../../../packages/memory-host-sdk/src/host/session-entry-render.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  MemoryProviderHandle,
  MemorySearchHit,
  MemorySearchPage,
} from "../../plugins/memory-provider-runtime-types.js";
import * as memoryRuntime from "../../plugins/memory-runtime.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { retainSessionListForegroundWork } from "../session-projection-work.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  requestContext,
  sessionReadHandlers,
  disposeSessionReadContexts,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

afterEach(() => vi.restoreAllMocks());

async function withSearchState(run: () => Promise<void>) {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    try {
      await run();
    } finally {
      await disposeSessionReadContexts();
    }
  });
}

async function search(
  context: GatewayRequestContext,
  client: GatewayClient,
  params: Record<string, unknown>,
) {
  const releaseForeground = retainSessionListForegroundWork();
  try {
    await initializeSessionReadContext(context);
    let response:
      | { ok: boolean; payload?: SessionsSearchResult; error?: { message?: string } }
      | undefined;
    const respond: RespondFn = (ok, payload, error) => {
      response = { ok, payload: payload as SessionsSearchResult, error };
    };
    await expectDefined(
      sessionReadHandlers["sessions.search"],
      "search handler",
    )({
      req: { type: "req", id: "semantic-search-test", method: "sessions.search" },
      params,
      context,
      client,
      respond,
      isWebchatConnect: () => false,
    });
    return expectDefined(response, "search response");
  } finally {
    releaseForeground();
  }
}

async function seed(
  name: string,
  owner: string,
  text: string,
  extra: Parameters<typeof upsertSessionEntryCore>[1] = {},
  agentId = "main",
) {
  const sessionKey = `agent:${agentId}:${name}`;
  const sessionId = `${agentId}-${name}`;
  const scope = { agentId, sessionKey };
  await upsertSessionEntryCore(scope, {
    sessionId,
    updatedAt: Date.now(),
    displayName: name,
    createdActor: { type: "human", source: "profile", id: owner },
    visibility: "shared",
    ...extra,
  });
  await persistSessionTranscriptTurn(
    { ...scope, sessionId },
    {
      cwd: "/fixture",
      updateMode: "none",
      messages: [{ message: { role: "user", content: text }, now: Date.now() }],
    },
  );
  return sessionKey;
}

const paletteScope = {
  configuredAgentsOnly: true,
  includeGlobal: false,
  includeUnknown: false,
  excludeSubagents: true,
  excludeCron: true,
  excludeSystem: true,
};

/** The memory-core path of a live transcript, so a format change breaks these tests. */
function transcriptPath(sessionId: string, agentId = "main") {
  return sessionPathForSessionIdentity(agentId, sessionId);
}

function sessionMemoryHit(id: string, score: number, source = "sessions"): MemorySearchHit {
  return {
    reference: { providerId: "memory-core", id, fragment: "L1-L2" },
    excerpt: `passage from ${id}`,
    score,
    source,
  };
}

type AgentSearch = (agentId: string, query: string) => Promise<MemorySearchPage>;

function stubSessionMemory(runSearch: AgentSearch, adapter: "legacy" | "native" = "legacy") {
  const leases: Array<{
    agentId: string;
    search: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }> = [];
  const open = vi
    .spyOn(memoryRuntime, "getActiveMemoryProviderCore")
    .mockImplementation(async ({ agentId }) => {
      const providerSearch = vi.fn(
        async (request: { query: string }) => await runSearch(agentId, request.query),
      );
      const close = vi.fn(async () => {});
      leases.push({ agentId, search: providerSearch, close });
      const provider: MemoryProviderHandle = {
        capabilities: {
          sources: ["memory", "sessions"],
          pagination: false,
          candidates: [],
          projectFilter: true,
        },
        search: providerSearch,
        get: vi.fn(),
        health: vi.fn(),
        close,
      };
      return { provider, providerId: "memory-core", adapter };
    });
  // Re-stubbing reuses the module spy; count only calls made against this stub.
  open.mockClear();
  return { leases, open };
}

function connectedClient(profileId: string) {
  const client = identifiedClient(profileId);
  client.connId = "semantic-search-conn";
  return client;
}

function semanticContext(config: OpenClawConfig) {
  const context = requestContext(config);
  const warn = vi.fn();
  context.logGateway = { ...context.logGateway, warn } as never;
  setRuntimeConfigSnapshot(config);
  return { context, warn };
}

const semanticSearch = (
  context: GatewayRequestContext,
  client: GatewayClient,
  extra: Record<string, unknown> = {},
) => search(context, client, { query: "heating", mode: "semantic", scope: paletteScope, ...extra });

test("semantic scope search returns only current transcripts of visible rows", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-viewer@example.test").id;
    const { context } = semanticContext({ agents: { entries: { main: {}, work: {} } } });
    const visible = await seed("heating-plan", owner, "boiler schedule");
    await seed("private-draft", "foreign", "boiler schedule", { visibility: "draft" });
    await seed("incognito-plan", owner, "boiler schedule", { incognito: true });
    const { leases, open } = stubSessionMemory(async (agentId) => ({
      hits:
        agentId === "main"
          ? [
              sessionMemoryHit(transcriptPath("main-heating-plan"), 0.4),
              sessionMemoryHit(transcriptPath("main-heating-plan"), 0.8),
              // Hidden, incognito, archived, foreign-agent, unknown rows and notes never surface.
              sessionMemoryHit(transcriptPath("main-private-draft"), 0.99),
              sessionMemoryHit(transcriptPath("main-incognito-plan"), 0.98),
              sessionMemoryHit(
                `${transcriptPath("main-heating-plan")}.reset.2026-11-01T10-00-00.000Z`,
                0.97,
              ),
              sessionMemoryHit(transcriptPath("main-heating-plan", "work"), 0.96),
              sessionMemoryHit(transcriptPath("main-unknown"), 0.95),
              sessionMemoryHit("memory/2026-11-01.md", 0.94, "memory"),
            ]
          : [sessionMemoryHit(transcriptPath("main-heating-plan", "work"), 0.93)],
      coverage: "complete",
    }));
    const result = await semanticSearch(context, connectedClient(owner));
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload).toEqual(
      expect.objectContaining({
        results: [],
        semantic: "ok",
        semanticResults: [
          {
            sessionKey: visible,
            sessionId: "main-heating-plan",
            snippet: `passage from ${transcriptPath("main-heating-plan")}`,
            score: 0.8,
          },
        ],
      }),
    );
    expect(result.payload?.sessions?.map((row) => row.key)).toEqual([visible]);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        purpose: "default",
        context: expect.objectContaining({
          authority: expect.objectContaining({ kind: "operator", connId: "semantic-search-conn" }),
        }),
      }),
    );
    expect(leases.map(({ agentId }) => agentId).toSorted()).toEqual(["main", "work"]);
    for (const { search: providerSearch, close } of leases) {
      expect(providerSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: "heating", sources: ["sessions"] }),
      );
      expect(close).toHaveBeenCalled();
    }
  });
});

test("semantic scope search ranks sessions by score and caps them at the limit", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-limit@example.test").id;
    const { context } = semanticContext({ agents: { entries: { main: {} } } });
    const names = ["first", "second", "third"];
    const keys = await Promise.all(names.map((name) => seed(name, owner, "boiler schedule")));
    stubSessionMemory(async () => ({
      hits: names.map((name, index) =>
        sessionMemoryHit(transcriptPath(`main-${name}`), 0.9 - index / 10),
      ),
    }));
    const result = await semanticSearch(context, connectedClient(owner), { limit: 2 });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.semanticResults?.map((hit) => hit.sessionKey)).toEqual(keys.slice(0, 2));
    expect(result.payload?.truncated).toBe(true);
  });
});

test("semantic scope search reports disabled, unavailable and partial memory search", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-status@example.test").id;
    const config: OpenClawConfig = { agents: { entries: { main: {}, work: {} } } };
    const { context, warn } = semanticContext(config);
    const visible = await seed("heating-plan", owner, "boiler schedule");
    const client = connectedClient(owner);

    const failing = stubSessionMemory(async () => {
      throw new Error("embedding provider offline");
    });
    expect(await semanticSearch(context, client)).toMatchObject({
      ok: true,
      payload: { results: [], semanticResults: [], semantic: "unavailable", sessions: [] },
    });
    expect(failing.leases.every(({ close }) => close.mock.calls.length === 1)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("embedding provider offline"));

    // One agent failing while another answers still returns the answering agent's matches.
    stubSessionMemory(async (agentId) => {
      if (agentId === "work") {
        throw new Error("work index unavailable");
      }
      return { hits: [sessionMemoryHit(transcriptPath("main-heating-plan"), 0.7)] };
    });
    expect(await semanticSearch(context, client)).toMatchObject({
      ok: true,
      payload: { semantic: "partial", semanticResults: [{ sessionKey: visible }] },
    });

    stubSessionMemory(async () => ({
      hits: [sessionMemoryHit(transcriptPath("main-heating-plan"), 0.7)],
      coverage: "partial",
    }));
    expect(await semanticSearch(context, client)).toMatchObject({
      ok: true,
      payload: { semantic: "partial", semanticResults: [{ sessionKey: visible }] },
    });

    // Native providers name passages with opaque references that cannot identify a session.
    const native = stubSessionMemory(
      async () => ({ hits: [sessionMemoryHit(transcriptPath("main-heating-plan"), 0.7)] }),
      "native",
    );
    expect(await semanticSearch(context, client)).toMatchObject({
      ok: true,
      payload: { semanticResults: [], semantic: "disabled" },
    });
    expect(
      native.leases.every(({ search: providerSearch }) => !providerSearch.mock.calls.length),
    ).toBe(true);

    // Without an authenticated operator connection there is no memory authority to use.
    const anonymous = stubSessionMemory(async () => ({ hits: [] }));
    expect(await semanticSearch(context, identifiedClient(owner))).toMatchObject({
      ok: true,
      payload: { semanticResults: [], semantic: "unavailable" },
    });
    expect(anonymous.open).not.toHaveBeenCalled();

    config.memory = { search: { rememberAcrossConversations: false } };
    const disabled = stubSessionMemory(async () => ({ hits: [] }));
    expect(await semanticSearch(context, client)).toMatchObject({
      ok: true,
      payload: { results: [], semanticResults: [], semantic: "disabled" },
    });
    expect(disabled.open).not.toHaveBeenCalled();
  });
});

test("semantic scope search opens only the requested agent's memory", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-agent@example.test").id;
    const { context } = semanticContext({ agents: { entries: { main: {}, work: {} } } });
    await seed("heating-plan", owner, "boiler schedule");
    const { open } = stubSessionMemory(async () => ({ hits: [] }));
    const result = await semanticSearch(context, connectedClient(owner), {
      scope: { ...paletteScope, agentId: "work" },
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(open.mock.calls.map(([params]) => params.agentId)).toEqual(["work"]);
  });
});

test("literal scope search never consults memory search", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-literal@example.test").id;
    const { context } = semanticContext({ agents: { entries: { main: {} } } });
    const visible = await seed("heating-plan", owner, "boiler schedule");
    const { open } = stubSessionMemory(async () => ({ hits: [] }));
    const result = await search(context, connectedClient(owner), {
      query: "boiler",
      scope: paletteScope,
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload?.results.map((hit) => hit.sessionKey)).toEqual([visible]);
    expect(result.payload).not.toHaveProperty("semantic");
    expect(result.payload).not.toHaveProperty("semanticResults");
    expect(open).not.toHaveBeenCalled();
  });
});
