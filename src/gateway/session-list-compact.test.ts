import { Value } from "typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { SessionsListParamsSchema } from "../../packages/gateway-protocol/src/schema/sessions-list.js";
import {
  buildSessionListParams,
  requestSessionListParams,
} from "../../ui/src/lib/sessions/session-requests.js";
import { buildSessionsListQuery } from "../../ui/src/pages/sessions/list-query.js";
import { createTestGatewayClient } from "../../ui/src/test-helpers/gateway-client.js";
import { replaceSessionEntrySync, loadSessionEntry } from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { sessionToolListPages } from "../shared/session-tool-list-page.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { serializeGatewayFrame } from "./serialized-json.js";
import { listSessions, requestContext } from "./server-methods/sessions-read-cache.test-support.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import * as listFilters from "./session-list-filters.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";
import type { SessionsListResult } from "./session-utils.types.js";

afterEach(() => vi.restoreAllMocks());

it("includes already-materialized titles in each compact Sessions page window", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "compact-reader");
    const hiddenOwner = ensureProfileForEmail("compact-hidden-owner@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const key = "agent:main:archive-review";
    const title = "Review the community archive";
    const now = Date.now();
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      { sessionId: "archive-review", updatedAt: now, subject: title, visibility: "shared" },
    );
    const nextKey = "agent:main:other";
    const nextTitle = "Plan the archive rollout";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: nextKey },
      { sessionId: "other", updatedAt: now - 1, subject: nextTitle, visibility: "shared" },
    );
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:hidden" },
      {
        sessionId: "hidden",
        updatedAt: now + 1,
        subject: "Private archive notes",
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: hiddenOwner },
      },
    );
    const query = buildSessionsListQuery("main", {
      includeGlobal: false,
      includeUnknown: false,
      statusFilter: "active",
      limit: "1",
    });
    const result = await listSessions({ context, client, request: buildSessionListParams(query) });
    expect(result).toMatchObject({ totalCount: 2, hasMore: true, nextOffset: 1 });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key, derivedTitle: title });
    expect(result.sessions[0]?.displayName).toBeUndefined();
    expect(result.sessions[0]?.lastMessagePreview).toBeUndefined();
    const next = await listSessions({
      context,
      client,
      request: buildSessionListParams({ ...query, offset: result.nextOffset! }),
    });
    expect(next).toMatchObject({ totalCount: 2, hasMore: false, nextOffset: null });
    expect(next.sessions).toHaveLength(1);
    expect(next.sessions[0]).toMatchObject({ key: nextKey, derivedTitle: nextTitle });
    expect(next.sessions[0]?.lastMessagePreview).toBeUndefined();
  });
});

it("reuses archived title selections only for the same viewer and query", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "archive-reader");
    const restricted = roleClient("none", "archive-restricted");
    const owner = ensureProfileForEmail("archive-owner@example.test").id;
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    prepareGatewayRecipientProfile(restricted);
    const first = { agentId: "main", sessionKey: "agent:main:first" };
    const second = { agentId: "main", sessionKey: "agent:main:second" };
    const entry = {
      updatedAt: now,
      archivedAt: now,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner },
    } as const;
    replaceSessionEntrySync(first, { ...entry, sessionId: "first", label: "Archive review" });
    replaceSessionEntrySync(second, {
      ...entry,
      sessionId: "second",
      updatedAt: now - 1,
      label: "Release notes",
    });
    const request = {
      source: "command-palette",
      rowMode: "compact",
      archived: true,
      searchTitlesOnly: true,
      search: "review",
      limit: 3,
    } as const;
    const list = () => listSessions({ context, client, request });
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const warm = await list();
    expect(warm).toMatchObject({ totalCount: 1, sessions: [{ key: first.sessionKey }] });
    expect(filter).toHaveBeenCalled();
    expect(await listSessions({ context, client: restricted, request })).toMatchObject({
      sessions: [],
      totalCount: 0,
      owners: [],
    });
    expect(
      await listSessions({ context, client, request: { ...request, search: "notes" } }),
    ).toMatchObject({
      sessions: [{ key: second.sessionKey }],
      totalCount: 1,
    });
    const ordinary = () => listSessions({ context, client, request: { archived: true } });
    const all = await ordinary();
    let search = "";
    for (const letter of "investigation") {
      search += letter;
      await listSessions({ context, client, request: { ...request, search } });
    }
    filter.mockClear();
    expect(await ordinary()).toEqual(all);
    expect(filter).not.toHaveBeenCalled();
    expect(await list()).toEqual(warm);
    expect(filter).not.toHaveBeenCalled();
    const toolPage = { ...request };
    sessionToolListPages.add(toolPage);
    await listSessions({ context, client, request: toolPage });
    expect(filter).toHaveBeenCalled();
    replaceSessionEntrySync(second, { ...loadSessionEntry(second)!, label: "Review notes" });
    expect(await list()).toMatchObject({
      sessions: [{ key: first.sessionKey }, { key: second.sessionKey }],
      totalCount: 2,
      owners: warm.owners,
    });
    replaceSessionEntrySync(first, { ...loadSessionEntry(first)!, visibility: "draft" });
    expect(await list()).toMatchObject({ sessions: [{ key: second.sessionKey }], totalCount: 1 });
    const recent = () =>
      listSessions({ context, client, request: { ...request, activeMinutes: 1 } });
    expect((await recent()).totalCount).toBe(1);
    clock.mockReturnValue(now + 60_001);
    expect((await recent()).totalCount).toBe(0);
  });
});

it("reuses free-text search partitions until a row or live-fact term changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "search-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const scopes = Array.from({ length: 6 }, (_entry, index) => ({
      agentId: "main",
      sessionKey: `agent:main:item-${index}`,
    }));
    for (const [index, scope] of scopes.entries()) {
      replaceSessionEntrySync(scope, {
        sessionId: `item-${index}`,
        updatedAt: now - index,
        label: `Review ${index}`,
        visibility: "shared",
      });
    }
    const request = { rowMode: "compact", search: "review", limit: 2 } as const;
    const list = () => listSessions({ context, client, request });
    const filter = vi.spyOn(listFilters, "filterSessionEntries");
    const warm = await list();
    expect(warm).toMatchObject({ totalCount: 6, hasMore: true });
    expect(warm.sessions.map((row) => row.key)).toEqual([
      scopes[0]!.sessionKey,
      scopes[1]!.sessionKey,
    ]);
    expect(filter).toHaveBeenCalled();
    filter.mockClear();
    expect(await list()).toEqual(warm);
    expect(filter).not.toHaveBeenCalled();
    replaceSessionEntrySync(scopes[0]!, { ...loadSessionEntry(scopes[0]!)!, label: "Plan 0" });
    const changed = await list();
    expect(changed).toMatchObject({ totalCount: 5 });
    expect(changed.sessions.map((row) => row.key)).toEqual([
      scopes[1]!.sessionKey,
      scopes[2]!.sessionKey,
    ]);
    expect(filter).toHaveBeenCalled();
    const running = { ...request, search: "running" };
    await listSessions({ context, client, request: running });
    filter.mockClear();
    await listSessions({ context, client, request: running });
    expect(filter).toHaveBeenCalled();
  });
});

it("evaluates the model search vocabulary only when a search needs it", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "vocabulary-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    // Keys hash across the 64 live partitions, so the miss walks many of them.
    for (let index = 0; index < 40; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:vocabulary-${index}` },
        {
          sessionId: `vocabulary-${index}`,
          updatedAt: now - index,
          label: `Review ${index}`,
          visibility: "shared",
        },
      );
    }
    await listSessions({ context, client, request: { rowMode: "compact", limit: 5 } });
    const vocabulary = vi.spyOn(getSessionRowProjection(context)!, "modelSearchMayMatch");
    const miss = await listSessions({
      context,
      client,
      request: { rowMode: "compact", search: "zzzz-no-such-session", limit: 5 },
    });
    expect(miss).toMatchObject({ totalCount: 0, sessions: [] });
    expect(vocabulary).toHaveBeenCalledTimes(1);

    // An active-only search bypasses the selection cache, and with no active session it has no
    // candidate that needs model facts, so it never builds the vocabulary.
    vocabulary.mockClear();
    const idle = await listSessions({
      context,
      client,
      request: { rowMode: "compact", search: "review", activeOnly: true, limit: 5 },
    });
    expect(idle).toMatchObject({ totalCount: 0, sessions: [] });
    expect(vocabulary).not.toHaveBeenCalled();

    // A label narrows the read to rows that match on their stored title; an unknown label narrows
    // it to none. Neither needs model facts.
    for (const label of ["Review 0", "No such label"]) {
      const narrowed = await listSessions({
        context,
        client,
        request: { rowMode: "compact", search: "review", label, limit: 5 },
      });
      expect(narrowed.sessions).toHaveLength(label === "Review 0" ? 1 : 0);
    }
    expect(vocabulary).not.toHaveBeenCalled();
  });
});

it("returns the same command-palette search results as an unlabeled request", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "palette-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    for (let index = 0; index < 8; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:palette-${index}` },
        {
          sessionId: `palette-${index}`,
          updatedAt: now - index,
          label: index === 6 ? "Unrelated" : `Palette run ${index}`,
          visibility: "shared",
        },
      );
    }
    // `source` is a diagnostic label: a run-state search and a row-only search answer the same.
    for (const search of ["run", "palette"]) {
      const request = { rowMode: "compact", search, limit: 2 } as const;
      const exact = await listSessions({ context, client, request, acceptsSerializedJson: true });
      const palette = await listSessions({
        context,
        client,
        request: { ...request, source: "command-palette" },
        acceptsSerializedJson: true,
      });
      expect(exact.hasMore).toBe(true);
      expect(palette).toEqual(exact);
    }
  });
});

it("re-matches goal usage search text when token usage changes without activity", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "goal-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const scope = { agentId: "main", sessionKey: "agent:main:goal-usage" };
    const write = (totalTokens: number) =>
      replaceSessionEntrySync(scope, {
        sessionId: "goal-usage",
        updatedAt: now,
        label: "Goal usage",
        visibility: "shared",
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        goal: createSessionGoalFixture("goal-usage", "Ship the roster", { tokenStart: 100 }),
      });
    const count = async (search: string) =>
      (await listSessions({ context, client, request: { rowMode: "compact", search, limit: 5 } }))
        .totalCount;
    write(300);
    expect(await count("200 used")).toBe(1);
    expect(await count("300 used")).toBe(0);
    write(400);
    expect(await count("200 used")).toBe(0);
    expect(await count("300 used")).toBe(1);
  });
});

it("refreshes origin titles and presents current usage on retained title matches", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "origin-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const scope = { agentId: "main", sessionKey: "agent:main:telegram:direct:123" };
    const now = Date.now();
    const update = (label: string, totalTokens: number) =>
      replaceSessionEntrySync(scope, {
        sessionId: "direct",
        updatedAt: now,
        archivedAt: now,
        visibility: "shared",
        delivery: {
          kind: "external",
          context: { channel: "telegram", accountId: "fixture", to: "123" },
          route: {
            channel: "telegram",
            accountId: "fixture",
            target: { to: "123", chatType: "direct" },
          },
          origin: { provider: "telegram", accountId: "fixture", to: "123", label },
        },
        totalTokens,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
    const list = () =>
      listSessions({
        context,
        client,
        request: { archived: true, searchTitlesOnly: true, search: "triage" },
      });
    update("Discussion", 100);
    expect((await list()).sessions).toEqual([]);
    update("Triage", 100);
    expect((await list()).sessions).toMatchObject([{ key: scope.sessionKey, totalTokens: 100 }]);
    update("Triage", 200);
    expect((await list()).sessions).toMatchObject([{ key: scope.sessionKey, totalTokens: 200 }]);
    update("Discussion", 200);
    expect((await list()).sessions).toEqual([]);
  });
});

it("reuses compact child rows through the real list handler and client decoder", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const context = requestContext(rolePolicyConfig());
    const client = roleClient("view", "compact-reader");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    prepareGatewayRecipientProfile(client);
    const parent = "agent:main:compact-parent";
    for (let index = 0; index < 18; index++) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: `agent:main:subagent:compact-${index}` },
        {
          sessionId: `compact-${index}`,
          label: `Child ${index}`,
          updatedAt: now - index,
          spawnedBy: parent,
          visibility: "shared",
        },
      );
    }
    const query = { rowMode: "compact", spawnedBy: parent, limit: 200 } as const;
    const wire: SessionsListResult[] = [];
    const bytes: number[] = [];
    const request = vi.fn(async (_method: string, params?: unknown) => {
      const result = await listSessions({
        context,
        client,
        acceptsSerializedJson: true,
        request: Value.Decode(SessionsListParamsSchema, params),
      });
      const encoded = serializeGatewayFrame({
        type: "res",
        id: "compact",
        ok: true,
        payload: result,
      });
      const wireText = encoded.toString();
      bytes.push(Buffer.byteLength(wireText));
      const decoded = JSON.parse(wireText).payload as SessionsListResult;
      wire.push(decoded);
      return decoded;
    });
    const browser = createTestGatewayClient(request);
    const release = retainSessionListForegroundWork();
    try {
      const legacy = await request("sessions.list", query);
      expect(legacy.sessions).toHaveLength(18);
      expect(legacy.rowsRevision).toBeUndefined();
      const first = await requestSessionListParams(browser, query, () => true);
      expect(first?.sessions).toEqual(legacy.sessions);
      expect(first?.rowsRevision).toEqual(expect.any(String));
      const repeat = await requestSessionListParams(browser, query, () => true);
      expect(repeat?.sessions).toEqual(first?.sessions);
      expect(wire.at(-1)).toMatchObject({ rowsUnchanged: true, sessions: [] });
      const scope = { agentId: "main", sessionKey: "agent:main:subagent:compact-5" };
      replaceSessionEntrySync(scope, { ...loadSessionEntry(scope)!, label: "Renamed child" });
      const changed = await requestSessionListParams(browser, query, () => true);
      expect(wire.at(-1)?.sessions).toHaveLength(1);
      expect(wire.at(-1)?.rowsDelta?.baseRevision).toBe(first?.rowsRevision);
      expect(changed?.sessions.find((row) => row.key === scope.sessionKey)?.label).toBe(
        "Renamed child",
      );
      const full = await request("sessions.list", query);
      expect(changed?.sessions).toEqual(full.sessions);
      expect(bytes[2]!).toBeLessThan(bytes[0]! / 3);
      expect(bytes[3]!).toBeLessThan(bytes[4]! / 3);
    } finally {
      release();
    }
  });
});
