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
import * as listFilters from "./session-list-filters.js";
import { retainSessionListForegroundWork } from "./session-projection-work.js";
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
      console.log(
        "COMPACT_LIST_BYTES",
        JSON.stringify({
          full: bytes[0],
          initial: bytes[1],
          unchanged: bytes[2],
          delta: bytes[3],
          changedFull: bytes[4],
        }),
      );
    } finally {
      release();
    }
  });
});
