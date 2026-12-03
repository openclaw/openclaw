/** Scoped semantic session search: memory-search hits limited to the caller's visible rows. */

import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, test, vi } from "vitest";
import type { SessionsSearchResult } from "../../../packages/gateway-protocol/src/index.js";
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
) {
  const agentId = "main";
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

function sessionMemoryHit(id: string, score: number, source = "sessions"): MemorySearchHit {
  return {
    reference: { providerId: "memory-core", id, fragment: "L1-L2" },
    excerpt: `passage from ${id}`,
    score,
    source,
  };
}

function stubSessionMemory(runSearch: (query: string) => Promise<MemorySearchPage>) {
  const provider = {
    capabilities: {
      sources: ["memory", "sessions"],
      pagination: false,
      candidates: [],
      projectFilter: true,
    },
    search: vi.fn(async (request: { query: string }) => await runSearch(request.query)),
    get: vi.fn(),
    health: vi.fn(),
    close: vi.fn(async () => {}),
  } satisfies MemoryProviderHandle;
  const open = vi
    .spyOn(memoryRuntime, "getActiveMemoryProviderCore")
    .mockResolvedValue({ provider, providerId: "memory-core", adapter: "legacy" });
  // Re-stubbing reuses the module spy; count only calls made against this stub.
  open.mockClear();
  return { provider, open };
}

function connectedClient(profileId: string) {
  const client = identifiedClient(profileId);
  client.connId = "semantic-search-conn";
  return client;
}

test("semantic scope search returns only current transcripts of visible rows", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-viewer@example.test").id;
    const context = requestContext({ agents: { entries: { main: {}, work: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
    const visible = await seed("heating-plan", owner, "boiler schedule");
    await seed("private-draft", "foreign", "boiler schedule", { visibility: "draft" });
    const { provider, open } = stubSessionMemory(async () => ({
      hits: [
        sessionMemoryHit("sessions/main/main-heating-plan.jsonl", 0.4),
        sessionMemoryHit("sessions/main/main-heating-plan.jsonl", 0.8),
        // Rows the caller cannot see, archived transcripts, foreign owners and notes never surface.
        sessionMemoryHit("sessions/main/main-private-draft.jsonl", 0.99),
        sessionMemoryHit(
          "sessions/main/main-heating-plan.jsonl.reset.2026-11-01T10-00-00.000Z",
          0.97,
        ),
        sessionMemoryHit("sessions/work/main-heating-plan.jsonl", 0.96),
        sessionMemoryHit("sessions/main/main-unknown.jsonl", 0.95),
        sessionMemoryHit("memory/2026-11-01.md", 0.94, "memory"),
      ],
      coverage: "complete",
    }));
    const result = await search(context, connectedClient(owner), {
      query: "heating",
      mode: "semantic",
      scope: paletteScope,
    });
    expect(result.ok, result.error?.message).toBe(true);
    expect(result.payload).toEqual(
      expect.objectContaining({
        results: [],
        semantic: "ok",
        semanticResults: [
          {
            sessionKey: visible,
            sessionId: "main-heating-plan",
            snippet: "passage from sessions/main/main-heating-plan.jsonl",
            score: 0.8,
          },
        ],
      }),
    );
    expect(result.payload?.sessions?.map((row) => row.key)).toEqual([visible]);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        context: expect.objectContaining({
          authority: expect.objectContaining({ kind: "operator", connId: "semantic-search-conn" }),
        }),
      }),
    );
    expect(provider.search).toHaveBeenCalledWith(
      expect.objectContaining({ query: "heating", sources: ["sessions"] }),
    );
    expect(provider.close).toHaveBeenCalled();
  });
});

test("semantic scope search reports disabled, unavailable and partial memory search", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-status@example.test").id;
    const config: OpenClawConfig = { agents: { entries: { main: {} } } };
    const context = requestContext(config);
    setRuntimeConfigSnapshot(config);
    const visible = await seed("heating-plan", owner, "boiler schedule");
    const client = connectedClient(owner);
    const semanticSearch = () =>
      search(context, client, { query: "heating", mode: "semantic", scope: paletteScope });

    const failing = stubSessionMemory(async () => {
      throw new Error("embedding provider offline");
    });
    expect(await semanticSearch()).toMatchObject({
      ok: true,
      payload: { results: [], semanticResults: [], semantic: "unavailable", sessions: [] },
    });
    expect(failing.provider.close).toHaveBeenCalled();

    stubSessionMemory(async () => ({
      hits: [sessionMemoryHit("sessions/main/main-heating-plan.jsonl", 0.7)],
      coverage: "partial",
    }));
    expect(await semanticSearch()).toMatchObject({
      ok: true,
      payload: { semantic: "partial", semanticResults: [{ sessionKey: visible }] },
    });

    config.memory = { search: { rememberAcrossConversations: false } };
    const disabled = stubSessionMemory(async () => ({ hits: [] }));
    expect(await semanticSearch()).toMatchObject({
      ok: true,
      payload: { results: [], semanticResults: [], semantic: "disabled" },
    });
    expect(disabled.open).not.toHaveBeenCalled();
  });
});

test("literal scope search never consults memory search", async () => {
  await withSearchState(async () => {
    const owner = ensureProfileForEmail("semantic-literal@example.test").id;
    const context = requestContext({ agents: { entries: { main: {} } } });
    setRuntimeConfigSnapshot(context.getRuntimeConfig());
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
