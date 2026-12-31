import fs from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../test/helpers/sqlite-parent-observer.js";
import type { ChannelDirectoryAdapter } from "../channels/plugins/types.adapters.js";
import type {
  ChannelDirectoryEntry,
  ChannelDirectoryEntryKind,
} from "../channels/plugins/types.core.js";
import type { ConversationIdentity } from "../config/sessions/conversation-identity.js";
import * as conversationRegistry from "../config/sessions/conversation-registry.js";
import {
  listConversations,
  prepareConversationRegistryScope,
  readConversation,
  resolveCurrentSessionPrimaryConversation,
} from "../config/sessions/conversation-registry.js";
import {
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { historyLane } from "../config/sessions/session-transcript-worker-resources.js";
import * as historyWorker from "../config/sessions/session-transcript-worker-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as channelResolution from "../infra/outbound/channel-resolution.js";
import * as outboundSession from "../infra/outbound/outbound-session.js";
import { createDeferredCore } from "../shared/deferred.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { registerConfirmedThread, runGatewayConversationList } from "./conversation-list.js";
import * as routeOwnership from "./conversation-route-ownership.js";
import { conversationHandlers } from "./server-methods/conversations.js";
import { callGatewayHandler } from "./server-methods/skills.test-helpers.js";

function outboundRoute(
  channel: string,
  target: string,
  kind: "direct" | "group" | "channel" = "direct",
  to = target,
) {
  const key = `agent:main:${channel}:${kind}:${target}`;
  return {
    sessionKey: key,
    baseSessionKey: key,
    peer: { kind, id: target },
    chatType: kind,
    from: `${channel}:${target}`,
    to,
  };
}

function directoryList(kind: ChannelDirectoryEntryKind, entries: Record<string, string>) {
  return vi.fn(async () => Object.entries(entries).map(([id, name]) => ({ kind, id, name })));
}

function selectByConversationRef<T extends { conversationRef: string }>(
  rows: T[],
  refs?: readonly string[],
) {
  return refs ? rows.filter((row) => refs.includes(row.conversationRef)) : rows;
}

function directoryFixture(
  channel: string,
  directory: ChannelDirectoryAdapter,
  route: (input: { target: string }) => Promise<ReturnType<typeof outboundRoute>>,
  registration: "none" | "capture" | "project" = "none",
) {
  let discovered: ConversationIdentity[] = [];
  vi.spyOn(channelResolution, "resolveOutboundChannelPlugin").mockImplementation(() => ({
    ...createChannelTestPluginBase({ id: channel }),
    config: {
      listAccountIds: () => ["default"],
      resolveAccount: () => ({ enabled: true, configured: true }),
      isEnabled: () => true,
      isConfigured: () => true,
    },
    directory,
  }));
  const resolveRoute = vi
    .spyOn(outboundSession, "resolveOutboundSessionRoute")
    .mockImplementation(route);
  vi.spyOn(conversationRegistry, "registerConversationAddresses").mockImplementation(
    async (
      _scope: unknown,
      identities: readonly ConversationIdentity[],
      _at = 0,
      isEligible = (values: readonly ConversationIdentity[]) => values.map(() => true),
    ) => {
      if (registration === "none") {
        return;
      }
      const eligible = isEligible(identities);
      discovered = identities.filter((_, index) => eligible[index]);
    },
  );
  vi.spyOn(conversationRegistry, "listConversations").mockImplementation(
    async (_scope, options) => {
      const rows = registration === "project" ? discovered : [];
      return selectByConversationRef(rows, options?.conversationRefs).map((identity) => ({
        conversationRef: identity.conversationRef,
        channel: identity.channel,
        accountId: identity.accountId,
        kind: identity.kind,
        peerId: identity.peerId,
        target: identity.deliveryTarget,
        label: identity.label,
        firstSeenAt: 100,
        lastSeenAt: 100,
      }));
    },
  );
  return {
    resolveRoute,
    get discovered() {
      return discovered;
    },
    run: (options: Partial<Parameters<typeof runGatewayConversationList>[0]> = {}) =>
      runGatewayConversationList({ config: {}, agentId: "main", channel, limit: 50, ...options }),
  };
}

const reefDelivery = {
  kind: "external" as const,
  route: {
    channel: "reef",
    accountId: "default",
    target: { to: "reef:room", chatType: "channel" as const },
  },
  context: { channel: "reef", accountId: "default", to: "reef:room" },
  origin: { provider: "reef", accountId: "default" },
};
const conversationEntry = (sessionId: string) => ({
  sessionId,
  updatedAt: 100,
  chatType: "channel" as const,
  delivery: reefDelivery,
});

describe("runGatewayConversationList", () => {
  afterEach(() => vi.restoreAllMocks());
  it("filters persisted routes before applying the result limit", async () => {
    const rows = ["finance", "personal"].map((accountId, index) => ({
      conversationRef: `conv_${String(index + 1).repeat(32)}`,
      channel: "reef",
      accountId,
      kind: "direct" as const,
      peerId: `${accountId}-peer`,
      target: `reef:${accountId}-peer`,
      firstSeenAt: 200 - index * 100,
      lastSeenAt: 200 - index * 100,
      label: `${accountId} Cafe\u0301`,
    }));
    vi.spyOn(conversationRegistry, "listConversations").mockImplementation(
      async (_scope, options = {}) =>
        options.limit === undefined ? rows : rows.slice(0, options.limit),
    );

    const result = await runGatewayConversationList({
      config: {
        agents: { entries: { personal: {}, finance: {} } },
        bindings: ["personal", "finance"].map((agentId) => ({
          type: "route" as const,
          agentId,
          match: { channel: "reef", accountId: agentId },
        })),
      },
      agentId: "personal",
      query: "CAFÉ",
      limit: 1,
    });
    const { peerId: _peerId, ...expected } = rows[1]!;
    expect(result.conversations).toMatchObject([expected]);
  });

  it.each(["direct", "group"] as const)(
    "discovers a trusted %s address preserving its native identity",
    async (kind) => {
      const direct = kind === "direct";
      const peerId = direct ? "canonical-peer" : "private-room-123";
      const target = direct ? "reef:peer-id-123" : `channel:${peerId}`;
      const sourceId = direct ? "peer-id-123" : target;
      const name = direct ? "Friendly Lobster" : "Private room";
      const query = direct ? "@molty" : undefined;
      const entryKind = direct ? "user" : "group";
      const list = vi.fn(async (): Promise<ChannelDirectoryEntry[]> => [
        { kind: entryKind, id: sourceId, name, ...(direct ? { handle: "@molty" } : {}) },
      ]);
      const fixture = directoryFixture(
        "reef",
        direct
          ? { listPeers: list, listGroups: async () => [] }
          : { listPeers: async () => [], listGroups: list },
        async () => ({
          ...outboundRoute("reef", peerId, kind, target),
          from: direct ? `reef:${peerId}` : `reef:group:${peerId}`,
        }),
        direct ? "project" : "capture",
      );
      const result = await fixture.run(direct ? { query } : {});
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: "default", limit: 50, ...(query ? { query } : {}) }),
      );
      if (direct) {
        expect(result.conversations).toMatchObject([
          {
            conversationRef: expect.stringMatching(/^conv_[a-f0-9]{32}$/u),
            channel: "reef",
            accountId: "default",
            kind,
            target,
            label: name,
          },
        ]);
        expect(result.conversations[0]).not.toHaveProperty("sessionId");
      }
      expect(fixture.discovered).toMatchObject([
        {
          channel: "reef",
          kind,
          peerId,
          deliveryTarget: target,
          ...(direct ? { nativeDirectUserId: peerId } : { nativeChannelId: peerId }),
        },
      ]);
    },
  );

  it.each([false, true])(
    "preserves session addresses during import with a second alias present %s",
    async (withAlias) => {
      const fixture = directoryFixture(
        "reef",
        {
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: [],
            resolveImport: async (entries) =>
              entries.map(({ id, name }) => ({ kind: "user", id: parent + "/" + id, name })),
            resolve: ({ target, threadId }) => {
              const id = target === parent ? threadId : target.split("/")[1];
              return id && (target === parent || target === parent + "/" + id)
                ? { target: parent + "/" + id, threadId: id }
                : undefined;
            },
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
        "project",
      );
      const saved = {
        channel: "reef",
        accountId: "default",
        kind: "direct" as const,
        peerId: "chat",
        target: "chat",
        conversationRef: "conv_" + "1".repeat(32),
        threadId: "77",
        label: "Invoices",
        observedFromSession: true as const,
        firstSeenAt: 10,
        lastSeenAt: 20,
      };
      const alias = {
        ...saved,
        conversationRef: "conv_" + "2".repeat(32),
        target: "chat/77",
        peerId: "chat/77",
        observedFromSession: undefined,
        label: undefined,
        lastSeenAt: 100,
      };
      const other = {
        ...saved,
        accountId: "other",
        threadId: "78",
        conversationRef: "conv_" + "3".repeat(32),
      };
      const unrelated = {
        ...saved,
        target: "another",
        peerId: "another",
        conversationRef: "conv_" + "4".repeat(32),
      };
      const matches = withAlias ? [alias, saved] : [saved];
      vi.mocked(listConversations).mockImplementation(async (_scope, options) => {
        return selectByConversationRef([...matches, unrelated, other], options?.conversationRefs);
      });
      const threads = { accountId: "default", parent: "chat" };
      const entries = [{ id: "77", name: "Override" }, { id: "78" }];
      for (const apply of [false, true]) {
        expect(
          await fixture.run({ threads: { ...threads, import: { entries, apply } } }),
        ).toMatchObject({
          threads: { import: { targets: ["chat/77", "chat/78"], alreadyKnown: 1, applied: apply } },
        });
      }
      expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(1);
      expect(listConversations).toHaveBeenNthCalledWith(1, expect.anything(), {
        channel: "reef",
        threadAddresses: {
          accountId: "default",
          threadIds: ["77", "78"],
          targets: ["chat/77", "chat/78"],
        },
      });
      for (const call of [2, 4]) {
        expect(listConversations).toHaveBeenNthCalledWith(call, expect.anything(), {
          channel: "reef",
          conversationRefs: matches.map((row) => row.conversationRef),
        });
      }
      expect(fixture.discovered).toMatchObject([{ deliveryTarget: "chat/78" }]);
      vi.mocked(listConversations)
        .mockResolvedValueOnce([saved])
        .mockResolvedValueOnce(withAlias ? [{ ...saved, target: "another" }] : []);
      await expect(
        fixture.run({ threads: { ...threads, import: { entries, apply: true } } }),
      ).rejects.toThrow("directory changed during import");
      expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(1);

      expect((await fixture.run({ threads })).conversations).toMatchObject([
        { conversationRef: saved.conversationRef, target: "chat/77", label: "Invoices" },
      ]);
    },
  );

  it("forwards the current thread owner from a general directory search", async () => {
    const fixture = directoryFixture(
      "reef",
      {
        listPeers: async () => [{ kind: "user", id: "chat/77", threadOwnerId: "second" }],
        listGroups: async () => [],
      },
      async ({ target }) => ({ ...outboundRoute("reef", target), threadId: "77" }),
      "capture",
    );
    await fixture.run({ query: "topics:chat" });
    expect(fixture.discovered).toMatchObject([
      { deliveryTarget: "chat/77", threadId: "77", metadata: { threadOwnerId: "second" } },
    ]);
  });

  it("checks the current thread owner before returning or deduplicating an imported name", async () => {
    let threadOwnerId = "first";
    const fixture = directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          threadOwnerId,
          entries: [],
          resolveImport: async (entries) =>
            entries.map(({ id, name }) => ({ kind: "user", id: parent + "/" + id, name })),
          resolve: ({ target }) =>
            target.startsWith("chat/") ? { target, threadId: target.slice(5) } : undefined,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
      "capture",
    );
    const threads = { accountId: "default", parent: "chat" };
    const saved = {
      channel: "reef",
      accountId: "default",
      kind: "direct" as const,
      peerId: "chat/77",
      target: "chat/77",
      conversationRef: "conv_" + "1".repeat(32),
      threadId: "77",
      threadOwnerId,
      label: "Invoices",
      firstSeenAt: 10,
      lastSeenAt: 20,
    };
    vi.mocked(listConversations).mockResolvedValue([saved]);
    const runImport = (apply: boolean) =>
      fixture.run({
        threads: { ...threads, import: { entries: [{ id: "77", name: "Orders" }], apply } },
      });
    expect(await fixture.run({ threads })).toMatchObject({
      conversations: [{ label: "Invoices" }],
    });
    expect(await runImport(false)).toMatchObject({ threads: { import: { alreadyKnown: 1 } } });
    vi.mocked(listConversations).mockResolvedValue([
      { ...saved, threadOwnerId: undefined, observedFromSession: true },
    ]);
    expect(await fixture.run({ threads })).toMatchObject({ conversations: [] });
    expect(await runImport(false)).toMatchObject({ threads: { import: { alreadyKnown: 0 } } });
    vi.mocked(listConversations).mockResolvedValue([saved]);
    threadOwnerId = "second";
    expect(await fixture.run({ threads })).toMatchObject({ conversations: [] });
    for (const apply of [false, true]) {
      expect(await runImport(apply)).toMatchObject({
        threads: { import: { alreadyKnown: 0, applied: apply } },
      });
    }
    expect(fixture.discovered).toMatchObject([
      { label: "Orders", metadata: { threadSource: "imported", threadOwnerId: "second" } },
    ]);
  });

  it("keeps the validated peer when a thread import routes to its parent", async () => {
    const fixture = directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: [],
          resolveImport: async (entries) =>
            entries.map(({ id, name }) => ({ kind: "user", id: parent + "/" + id, name })),
          resolve: ({ target, peerId }) => {
            const id = target === parent ? peerId?.split("/")[1] : target.split("/")[1];
            return id ? { target: parent + "/" + id, threadId: id } : undefined;
          },
        }),
      },
      async ({ target }) =>
        outboundRoute("reef", target.replace("chat/", "topic/"), "direct", "chat"),
      "project",
    );
    const run = (apply: boolean) =>
      fixture.run({
        threads: {
          accountId: "default",
          parent: "chat",
          import: { entries: [{ id: "77", name: "Orders" }], apply },
        },
      });
    for (const apply of [false, true]) {
      expect(await run(apply)).toMatchObject({
        threads: { import: { targets: ["chat/77"], alreadyKnown: 0, applied: apply } },
      });
    }
    expect(fixture.discovered).toMatchObject([
      { deliveryTarget: "chat", peerId: "topic/77", label: "Orders" },
    ]);
    expect(await run(false)).toMatchObject({ threads: { import: { alreadyKnown: 1 } } });
    expect(listConversations).toHaveBeenNthCalledWith(3, expect.anything(), {
      channel: "reef",
      threadAddresses: {
        accountId: "default",
        threadIds: ["77"],
        targets: ["chat/77", "topic/77"],
      },
    });
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(1);
  });

  it("counts prepared topics before ordinary discovery without importing their labels", async () => {
    const fixture = directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: [
            { kind: "user", id: "chat/23" },
            { kind: "user", id: "chat/24" },
          ],
          resolveImport: async (entries) =>
            entries.map(({ id, name }) => ({ kind: "user", id: parent + "/" + id, name })),
          resolve: ({ target }) =>
            target.startsWith("chat/") ? { target, threadId: target.slice(5) } : undefined,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
      "project",
    );
    const threads = { accountId: "default", parent: "chat" };
    const entries = [{ id: "23", name: "Unverified" }];
    for (const alreadyListed of [false, true]) {
      if (alreadyListed) {
        await fixture.run({ threads });
      }
      for (const apply of [false, true]) {
        expect(
          await fixture.run({ threads: { ...threads, import: { entries, apply } } }),
        ).toMatchObject({
          threads: { import: { targets: ["chat/23"], alreadyKnown: 1, applied: apply } },
        });
      }
      expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(
        alreadyListed ? 1 : 0,
      );
      expect(fixture.discovered.some((entry) => entry.label === "Unverified")).toBe(false);
    }
  });

  function threadImportFixture(onRegistered = vi.fn(async () => {})) {
    return directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: [{ kind: "user", id: "chat/ordinary" }],
          onRegistered,
          resolveImport: async (entries) =>
            entries.map(({ id, name }) => ({ kind: "user", id: parent + "/" + id, name })),
          resolve: ({ target }) =>
            target.startsWith("chat/") ? { target, threadId: target.slice(5) } : undefined,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
      "project",
    );
  }

  it("reports committed imports when config changes after registration", async () => {
    const fixture = threadImportFixture();
    const config = {};
    const threads = {
      accountId: "default",
      parent: "chat",
      import: { apply: true, entries: [{ id: "12" }] },
    };
    const result = await fixture.run({
      threads,
      config,
      readCurrentConfig: () => (fixture.discovered.length ? {} : config),
    });
    expect(result.threads?.import).toMatchObject({ targets: ["chat/12"], applied: true });
    expect(fixture.discovered).toMatchObject([{ deliveryTarget: "chat/12" }]);
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(1);
  });

  it("rejects stale imports at commit admission before publishing addresses", async () => {
    const fixture = threadImportFixture();
    const config = {};
    let current = config;
    await expect(
      fixture.run({
        threads: {
          accountId: "default",
          parent: "chat",
          import: { apply: true, entries: [{ id: "12" }] },
        },
        config,
        readCurrentConfig: () => current,
        assertMutationCurrent: () => {
          current = {};
        },
      }),
    ).rejects.toThrow(/directory changed/);
    expect(fixture.discovered).toEqual([]);
  });

  it("previews scoped imports without registration and checks every address before applying", async () => {
    const onRegistered = vi.fn(async () => {});
    const fixture = threadImportFixture(onRegistered);
    const entries = [{ id: "12", name: "Builds" }, { id: "12" }, { id: "13" }];
    const preview = { accountId: "default", parent: "chat", import: { entries, apply: false } };
    expect(await fixture.run({ threads: preview })).toMatchObject({
      conversations: [],
      threads: {
        import: { targets: ["chat/12", "chat/13"], duplicates: 1, alreadyKnown: 0, applied: false },
      },
    });
    expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
    const threads = { ...preview, import: { entries, apply: true } };
    await expect(fixture.run({ threads: { ...threads, notice: "show" } })).rejects.toThrow(
      /separately/,
    );
    await expect(
      fixture.run({
        threads: {
          ...threads,
          import: { apply: true, entries: [...entries, { id: "12", name: "Other" }] },
        },
      }),
    ).rejects.toThrow(/Two names/);
    await expect(
      fixture.run({
        threads,
        config: {
          agents: { entries: { main: {}, other: {} } },
          bindings: [
            { type: "route", agentId: "other", match: { channel: "reef", accountId: "default" } },
          ],
        },
      }),
    ).rejects.toThrow(/unavailable/);
    expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
    expect(await fixture.run({ threads })).toMatchObject({
      threads: { import: { applied: true } },
    });
    expect(fixture.discovered).toMatchObject([
      { deliveryTarget: "chat/12", label: "Builds", metadata: { threadSource: "imported" } },
      { deliveryTarget: "chat/13", metadata: { threadSource: "imported" } },
    ]);
    expect(await fixture.run({ threads: preview })).toMatchObject({
      threads: { import: { alreadyKnown: 2 } },
    });
    const mixed = [{ id: "13" }, { id: "14", name: "Design" }, { id: "12" }];
    expect(
      await fixture.run({ threads: { ...threads, import: { entries: mixed, apply: true } } }),
    ).toMatchObject({
      threads: {
        import: { targets: ["chat/13", "chat/14", "chat/12"], alreadyKnown: 2, applied: true },
      },
    });
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(2);
    expect(fixture.discovered).toMatchObject([
      { deliveryTarget: "chat/14", label: "Design", metadata: { threadSource: "imported" } },
    ]);
    expect(onRegistered).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps the session when discovery finds a second address for one topic (session first %s)",
    async (sessionFirst) => {
      const fixture = directoryFixture(
        "reef",
        {
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: [],
            resolve: ({ target, threadId }) =>
              (target === parent && threadId === "77") || target === parent + "/77"
                ? { target: parent + "/77", threadId: "77", observedAt: sessionFirst ? 15 : 25 }
                : undefined,
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
      );
      const saved = {
        channel: "reef",
        accountId: "default",
        kind: "direct" as const,
        peerId: "chat",
        target: "chat",
        conversationRef: "conv_" + "1".repeat(32),
        threadId: "77",
        label: "Invoices",
        observedFromSession: true as const,
        firstSeenAt: 10,
        lastSeenAt: 20,
      };
      const newer = {
        ...saved,
        peerId: "chat/77",
        target: "chat/77",
        conversationRef: "conv_" + "2".repeat(32),
        label: undefined,
        observedFromSession: undefined,
        lastSeenAt: 100,
      };
      vi.mocked(listConversations).mockResolvedValue(
        sessionFirst ? [saved, newer] : [newer, saved],
      );
      const page = await fixture.run({ threads: { accountId: "default", parent: "chat" } });
      expect(page.conversations).toMatchObject([
        {
          conversationRef: saved.conversationRef,
          target: "chat/77",
          label: "Invoices",
          lastSeenAt: 20,
          thread: { source: "session", observedAt: sessionFirst ? 20 : 25 },
        },
      ]);
    },
  );

  it("lists threads without claiming a notice that cannot be acknowledged", async () => {
    const notice = vi.fn(async () => "Partial catalogue");
    const fixture = directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: [{ kind: "user", id: "chat/11" }],
          resolve: ({ target }) => ({ target, threadId: "11" }),
          notice,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
      "project",
    );
    const page = await fixture.run({
      operatorId: "op",
      limit: 1,
      threads: { parent: "chat", accountId: "default", notice: "show" },
    });
    expect(page.conversations).toMatchObject([{ target: "chat/11" }]);
    expect(page.threads).toEqual({ parent: "chat", partial: true, hasMore: false });
    expect(notice).not.toHaveBeenCalled();
  });

  it("filters by parent and account before paging, verifies the cursor and separates notice acknowledgement", async () => {
    const listPeers = vi.fn(async () => []);
    const notice = vi.fn(async () => "Partial catalogue");
    const acknowledgeThreadNotice = vi.fn(async () => {});
    const onRegistered = vi.fn(async () => {});
    const fixture = directoryFixture(
      "reef",
      {
        listPeers,
        acknowledgeThreadNotice,
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: [],
          onRegistered,
          notice,
          resolve: ({ target, threadId }) =>
            target.startsWith(parent + "/") && threadId
              ? { threadId, target, name: threadId === "12" ? "Current " + threadId : undefined }
              : undefined,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
    );
    const rows = ["other/11", "chat/90", "chat/22", "chat/12", "chat/12"].map((target, i) => ({
      conversationRef: `conv_${String(i + 1).repeat(32)}`,
      channel: "reef",
      kind: "direct" as const,
      accountId: i === 1 ? "sibling" : "default",
      peerId: target,
      target,
      threadId: target.split("/")[1],
      firstSeenAt: 1,
      lastSeenAt: i + 2,
      label: "Local label",
      observedFromSession: true as const,
    }));
    vi.mocked(listConversations).mockResolvedValue(rows);
    const threads = { parent: "chat", accountId: "default" };
    const first = await fixture.run({ limit: 1, threads });
    expect(first.threads).toEqual({
      parent: "chat",
      hasMore: true,
      partial: true,
      nextPageToken: rows[4]!.conversationRef,
    });
    expect(first.conversations).toMatchObject([
      {
        target: "chat/12",
        label: "Current 12",
        thread: { source: "session", observedAt: 6 },
      },
    ]);
    expect(listPeers).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    const last = await fixture.run({
      limit: 1,
      operatorId: "op",
      threads: {
        ...threads,
        pageToken: first.threads?.nextPageToken,
        notice: "show",
      },
    });
    expect(last.conversations).toMatchObject([{ target: "chat/22", label: "Local label" }]);
    expect(last.threads).toEqual({
      parent: "chat",
      hasMore: false,
      partial: true,
      notice: "Partial catalogue",
    });
    const ack = { ...threads, notice: "acknowledge" as const };
    await expect(fixture.run({ threads: ack })).rejects.toThrow(/same operator/);
    await expect(
      fixture.run({ operatorId: "op", threads: { ...ack, pageToken: "old" } }),
    ).rejects.toThrow(/without a page token/);
    await expect(fixture.run({ operatorId: "op", threads: ack })).resolves.toEqual({
      conversations: [],
    });
    expect(acknowledgeThreadNotice).toHaveBeenCalledOnce();
    expect(acknowledgeThreadNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        ...threads,
        operatorId: "op",
        assertCurrent: expect.any(Function),
      }),
    );
    expect(notice).toHaveBeenCalledOnce();
    expect(onRegistered).toHaveBeenCalledTimes(2);
    expect(listConversations).toHaveBeenCalledTimes(2);
    await expect(
      fixture.run({ threads: { ...threads, pageToken: rows[0]!.conversationRef } }),
    ).rejects.toThrow(/page token/);
    await expect(fixture.run({ threads: { ...threads, accountId: "unknown" } })).rejects.toThrow(
      /configured/,
    );
    expect(fixture.resolveRoute).not.toHaveBeenCalled();
  });

  it.for(["reminder claim", "registration checkpoint"] as const)(
    "keeps the authorized thread page when a %s fails and retries on the next listing",
    async (stage) => {
      const onRegistered = vi.fn(async () => {});
      const config = {};
      let current = config;
      let revoked = false;
      const notice = vi.fn(async () => "Partial catalogue");
      const acknowledgeThreadNotice = vi.fn(async () => {});
      const fixture = directoryFixture(
        "reef",
        {
          acknowledgeThreadNotice,
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: ["chat/11", "chat/22"].map((id) => ({ kind: "user", id })),
            resolve: ({ target }) => ({ target, threadId: target.split("/")[1]! }),
            onRegistered,
            notice,
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
        "project",
      );
      const show = () =>
        fixture.run({
          config,
          readCurrentConfig: () => current,
          assertMutationCurrent: () => {
            if (revoked) {
              throw new Error("Request revoked");
            }
          },
          operatorId: "op",
          limit: 1,
          threads: { parent: "chat", accountId: "default", notice: "show" },
        });
      const write = stage === "reminder claim" ? notice : onRegistered;
      const failure = new Error("Directory write unavailable");
      write.mockRejectedValueOnce(failure);
      const first = await show();
      expect(first.conversations).toMatchObject([{ target: "chat/11" }]);
      expect(first.threads).toMatchObject({
        partial: true,
        hasMore: true,
        nextPageToken: expect.any(String),
      });
      expect(first.threads?.notice).toBe(
        stage === "reminder claim" ? undefined : "Partial catalogue",
      );
      expect(write).toHaveBeenCalledOnce();
      const retry = await show();
      expect(retry).toEqual({
        ...first,
        threads: { ...first.threads, notice: "Partial catalogue" },
      });
      expect(write).toHaveBeenCalledTimes(2);
      expect(acknowledgeThreadNotice).not.toHaveBeenCalled();
      write.mockImplementationOnce(async () => {
        current = {};
        throw failure;
      });
      await expect(show()).rejects.toThrow(/directory changed/);
      current = config;
      write.mockImplementationOnce(async () => {
        revoked = true;
        throw failure;
      });
      await expect(show()).rejects.toThrow("Request revoked");
    },
  );

  it("returns a committed notice acknowledgement across a config change and checks before writing", async () => {
    const config = {};
    let current = config;
    let saved = false;
    let replaceBeforeCommit = true;
    const fixture = directoryFixture(
      "reef",
      {
        acknowledgeThreadNotice: async ({ assertCurrent }) => {
          if (replaceBeforeCommit) {
            current = {};
          }
          assertCurrent();
          saved = true;
          current = {};
        },
      },
      async ({ target }) => outboundRoute("reef", target),
    );
    const acknowledge = () =>
      fixture.run({
        config,
        readCurrentConfig: () => current,
        operatorId: "op",
        threads: { parent: "chat", accountId: "default", notice: "acknowledge" },
      });
    await expect(acknowledge()).rejects.toThrow(/directory changed/);
    expect(saved).toBe(false);
    current = config;
    replaceBeforeCommit = false;
    await expect(acknowledge()).resolves.toEqual({ conversations: [] });
    expect(saved).toBe(true);
  });

  it.each(["none", "one", "different", "unresolved"])(
    "retries thread backfill with %s of the expected routes available",
    async (routes) => {
      let unresolved = routes === "unresolved";
      const onRegistered = vi.fn(async () => {});
      const fixture = directoryFixture(
        "reef",
        {
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: ["chat/11", "chat/22"].map((id) => ({ kind: "user", id })),
            resolve: ({ target }) =>
              target.startsWith(parent + "/") && !(unresolved && target === "chat/11")
                ? { target, threadId: target.split("/")[1]! }
                : undefined,
            onRegistered,
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
        "project",
      );
      if (!unresolved) {
        fixture.resolveRoute.mockResolvedValueOnce(
          routes === "different" ? outboundRoute("reef", "chat/22") : null,
        );
      }
      if (routes === "none") {
        fixture.resolveRoute.mockResolvedValueOnce(null);
      }
      const options = { threads: { accountId: "default", parent: "chat" }, limit: 1 };
      const partial = await fixture.run(options);
      expect(partial.conversations.map(({ target }) => target)).toEqual(
        routes === "none" ? [] : ["chat/22"],
      );
      expect(onRegistered).not.toHaveBeenCalled();

      unresolved = false;
      const retried = await fixture.run(options);
      expect(retried.threads?.hasMore).toBe(true);
      expect(retried.conversations[0]?.target).toBe("chat/11");
      expect(onRegistered).toHaveBeenCalledOnce();
    },
  );

  it("registers only selected thread addresses and rejects config changes before a delayed listing completes", async () => {
    const onRegistered = vi.fn(async () => {});
    const config = {};
    let current = config;
    let targets = ["chat/11", "elsewhere/45"];
    const fixture = directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ parent }) => ({
          parent,
          entries: targets.map((id) => ({ kind: "user", id })),
          resolve: ({ target }) =>
            target.startsWith(parent + "/") ? { target, threadId: "11" } : undefined,
          onRegistered,
        }),
      },
      async ({ target }) => outboundRoute("reef", target),
      "project",
    );
    const query = {
      config,
      readCurrentConfig: () => current,
      threads: { accountId: "default", parent: "chat" },
    };
    const page = await fixture.run(query);
    expect(page.conversations).toMatchObject([{ target: "chat/11", threadId: "11" }]);
    expect(fixture.resolveRoute).toHaveBeenCalledTimes(1);
    expect(onRegistered).not.toHaveBeenCalled();
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(Number),
      expect.any(Function),
      { query: { channel: "reef" }, preserveExisting: true },
    );
    targets = ["chat/11"];
    await fixture.run(query);
    expect(onRegistered).toHaveBeenCalledOnce();
    fixture.resolveRoute.mockImplementationOnce(async ({ target }) => {
      current = {};
      return outboundRoute("reef", target);
    });
    await expect(fixture.run(query)).rejects.toThrow(/directory changed/);
    expect(onRegistered).toHaveBeenCalledOnce();
    current = config;
    onRegistered.mockImplementationOnce(async () => {
      current = {};
    });
    await expect(fixture.run(query)).rejects.toThrow(/directory changed/);
    expect(onRegistered).toHaveBeenCalledTimes(2);
  });

  it("registers a confirmed native thread with its eligible owner before any listing", async () => {
    const fixture = directoryFixture(
      "reef",
      {},
      async ({ target }) => ({ ...outboundRoute("reef", target), threadId: "12" }),
      "capture",
    );
    const input = {
      agentId: "main",
      accountId: "default",
      config: {},
      plugin: createChannelTestPluginBase({ id: "reef" }),
      entry: { id: "chat/12", kind: "user" as const, threadId: "12", name: "Builds" },
      assertCurrent: vi.fn(),
    };
    await expect(
      registerConfirmedThread({ ...input, entry: { ...input.entry, threadId: "13" } }),
    ).rejects.toThrow(/original address/);
    await expect(
      registerConfirmedThread({
        ...input,
        config: {
          agents: { entries: { main: {}, other: {} } },
          bindings: [
            { type: "route", agentId: "other", match: { channel: "reef", accountId: "default" } },
          ],
        },
      }),
    ).rejects.toThrow(/does not own/);
    expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
    await registerConfirmedThread(input);
    expect(fixture.discovered).toMatchObject([
      {
        deliveryTarget: "chat/12",
        threadId: "12",
        accountId: "default",
        metadata: { threadSource: "observed" },
      },
    ]);
    expect(fixture.discovered[0]).not.toHaveProperty("label");
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(Number),
      expect.any(Function),
      {
        query: { conversationRef: fixture.discovered[0]?.conversationRef },
        preserveExisting: true,
      },
    );
    input.assertCurrent
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error("owner changed");
      });
    await expect(registerConfirmedThread(input)).rejects.toThrow("owner changed");
  });

  const threadScope = { accountId: "default", parent: "chat" };
  const listThreads = (params: Record<string, unknown> = {}) =>
    callGatewayHandler(conversationHandlers, "conversations.list", {
      agentId: "main",
      channel: "reef",
      threads: threadScope,
      ...params,
    });

  it.each([
    [
      "a stale cursor",
      { threads: { ...threadScope, pageToken: "old" } },
      "Start a new thread listing",
    ],
    ["a search query", { query: "invoices" }, "Omit the search query"],
    [
      "an unknown account",
      { threads: { ...threadScope, accountId: "other" } },
      "configured and enabled account",
    ],
    [
      "a paged acknowledgement",
      { threads: { ...threadScope, notice: "acknowledge", pageToken: "old" } },
      "without a page token",
    ],
  ] as const)(
    "returns INVALID_REQUEST for a thread listing with %s",
    async (_case, params, message) => {
      const onRegistered = vi.fn(async () => {});
      const acknowledgeThreadNotice = vi.fn(async () => {});
      directoryFixture(
        "reef",
        {
          acknowledgeThreadNotice,
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: [],
            resolve: () => undefined,
            onRegistered,
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
      );
      await expect(listThreads(params)).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: expect.stringContaining(message) },
      });
      expect(onRegistered).not.toHaveBeenCalled();
      expect(acknowledgeThreadNotice).not.toHaveBeenCalled();
    },
  );

  it("returns INVALID_REQUEST for a thread listing without a listing adapter", async () => {
    directoryFixture("reef", {}, async ({ target }) => outboundRoute("reef", target));
    await expect(listThreads()).resolves.toMatchObject({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: expect.stringContaining("does not support listing"),
      },
    });
  });

  it("returns INVALID_REQUEST when the directory rejects the supplied parent", async () => {
    directoryFixture(
      "reef",
      {
        prepareThreadListing: async ({ inputError }) => {
          throw inputError("Choose a parent without a thread suffix.");
        },
      },
      async ({ target }) => outboundRoute("reef", target),
    );
    await expect(listThreads()).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "Choose a parent without a thread suffix." },
    });
    expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
  });

  it.each([
    ["ID", { id: "  " }],
    ["name", { id: "12", name: " \t " }],
  ] as const)(
    "rejects a blank import %s before the Gateway consults the directory",
    async (_, entry) => {
      const prepare = vi.fn(async () => {
        throw new Error("unexpected lookup");
      });
      directoryFixture("reef", { prepareThreadListing: prepare }, async ({ target }) =>
        outboundRoute("reef", target),
      );
      await expect(
        listThreads({ threads: { ...threadScope, import: { entries: [entry], apply: true } } }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: expect.stringContaining("nonblank") },
      });
      expect(prepare).not.toHaveBeenCalled();
      expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["denied", "INVALID_REQUEST"],
    ["unavailable", "UNAVAILABLE"],
  ] as const)("reports %s import eligibility through the Gateway", async (outcome, code) => {
    threadImportFixture();
    const dispose = vi.fn();
    vi.spyOn(routeOwnership, "prepareConversationRouteEligibilitiesForAgent").mockResolvedValue({
      read: () => [outcome],
      dispose,
    });
    await expect(
      listThreads({
        threads: { ...threadScope, import: { entries: [{ id: "12" }], apply: true } },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code } });
    expect(dispose).toHaveBeenCalledOnce();
    expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
  });

  it("normalizes import names and IDs before the Gateway compares duplicate addresses", async () => {
    const fixture = threadImportFixture();
    const entries = [
      { id: "12", name: "Builds" },
      { id: " 12 ", name: " Builds " },
    ];
    for (const apply of [false, true]) {
      await expect(
        listThreads({ threads: { ...threadScope, import: { entries, apply } } }),
      ).resolves.toMatchObject({
        ok: true,
        response: {
          threads: { import: { targets: ["chat/12"], duplicates: 1, applied: apply } },
        },
      });
    }
    expect(conversationRegistry.registerConversationAddresses).toHaveBeenCalledTimes(1);
    expect(fixture.discovered).toMatchObject([{ deliveryTarget: "chat/12", label: "Builds" }]);
  });

  it.each([
    ["a page token", "INVALID_REQUEST", "separately"],
    ["an unsupported directory", "INVALID_REQUEST", "cannot import"],
    ["conflicting names", "INVALID_REQUEST", "Two names"],
    ["an interrupted lookup", "UNAVAILABLE", "interrupted"],
    ["an incomplete lookup", "UNAVAILABLE", "resolve every thread"],
  ] as const)(
    "reports a thread import with %s through the Gateway",
    async (scenario, code, message) => {
      directoryFixture(
        "reef",
        {
          prepareThreadListing: async ({ parent }) => ({
            parent,
            entries: [],
            resolve: ({ target }) => ({ target, threadId: "12" }),
            resolveImport:
              scenario === "an unsupported directory"
                ? undefined
                : async (entries) => {
                    if (scenario === "an interrupted lookup") {
                      throw new Error("Provider lookup interrupted");
                    }
                    if (scenario === "an incomplete lookup") {
                      return [];
                    }
                    return entries.map(({ id, name }) => ({
                      kind: "user" as const,
                      id: parent + "/" + id,
                      name,
                    }));
                  },
          }),
        },
        async ({ target }) => outboundRoute("reef", target),
      );
      const entries = [{ id: "12", name: "Builds" }];
      if (scenario === "conflicting names") {
        entries.push({ id: "12", name: "Design" });
      }
      await expect(
        listThreads({
          threads: {
            ...threadScope,
            ...(scenario === "a page token" ? { pageToken: "old" } : {}),
            import: { entries, apply: true },
          },
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: { code, message: expect.stringContaining(message) },
      });
      expect(conversationRegistry.registerConversationAddresses).not.toHaveBeenCalled();
    },
  );

  it.each(["directory", "registry"])(
    "keeps a thread listing retryable after a %s failure",
    async (stage) => {
      const failure = new Error("Listing temporarily unavailable");
      directoryFixture(
        "reef",
        {
          prepareThreadListing: async ({ parent }) => {
            if (stage === "directory") {
              throw failure;
            }
            return { parent, entries: [], resolve: () => undefined };
          },
        },
        async ({ target }) => outboundRoute("reef", target),
      );
      if (stage === "registry") {
        vi.mocked(listConversations).mockRejectedValueOnce(failure);
      }
      await expect(listThreads()).resolves.toMatchObject({
        ok: false,
        error: { code: "UNAVAILABLE", message: failure.message },
      });
    },
  );

  it("merges live directory adapters with config-backed entries", async () => {
    const listPeers = directoryList("user", {
      "stale-peer": "Stale Peer",
      "shared-peer": "Configured Shared Peer",
    });
    const listPeersLive = directoryList("user", {
      "live-peer": "Live Peer",
      "shared-peer": "Live Shared Peer",
    });
    const listGroups = directoryList("group", { "stale-group": "Stale Group" });
    const listGroupsLive = directoryList("group", { "live-group": "Live Group" });
    const fixture = directoryFixture(
      "discord",
      { listPeers, listPeersLive, listGroups, listGroupsLive },
      async ({ target }) =>
        outboundRoute("discord", target, target.endsWith("-peer") ? "direct" : "channel"),
    );
    await fixture.run();

    expect(fixture.resolveRoute.mock.calls.map(([input]) => input.target)).toEqual([
      "stale-peer",
      "shared-peer",
      "live-peer",
      "stale-group",
      "live-group",
    ]);
    expect(fixture.resolveRoute).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "shared-peer",
        resolvedTarget: expect.objectContaining({ display: "Live Shared Peer" }),
      }),
    );
  });

  it("retains configured peers when live discovery is empty or fails", async () => {
    const listPeers = directoryList("user", { "configured-peer": "Configured Peer" });
    const listPeersLive = vi.fn(async ({ query }: { query?: string | null }) =>
      query ? [{ kind: "user" as const, id: "live-peer", name: "Live Peer" }] : [],
    );
    listPeersLive.mockRejectedValueOnce(new Error("directory unavailable"));
    const fixture = directoryFixture("discord", { listPeers, listPeersLive }, async ({ target }) =>
      outboundRoute("discord", target),
    );
    await fixture.run();
    await fixture.run();

    expect(listPeersLive.mock.calls.map(([input]) => input)).toEqual([
      expect.not.objectContaining({ query: expect.anything() }),
      expect.not.objectContaining({ query: expect.anything() }),
    ]);
    expect(fixture.resolveRoute.mock.calls.map(([input]) => input.target)).toEqual([
      "configured-peer",
      "configured-peer",
    ]);
  });
});

describe("worker conversation reads", () => {
  let state: OpenClawTestState;
  let storePath: string;
  const sessionKey = "agent:main:reef:channel:room";
  const sessionId = "conversation-read-session";
  const config = (): OpenClawConfig => ({
    agents: {
      defaults: { sessionStore: { agentId: "main" } },
      entries: { main: {}, other: {} },
    },
    bindings: [{ type: "route", agentId: "main", match: { channel: "reef" } }],
    session: { store: storePath },
  });
  const scope = () => ({ agentId: "main", storePath, sessionKey, sessionId });

  beforeAll(async () => {
    state = await createOpenClawTestState({ scenario: "minimal" });
    storePath = state.statePath("shared-conversations.sqlite");
    openOpenClawAgentDatabase({ agentId: "physical-owner", path: storePath });
    replaceSessionEntrySync(scope(), conversationEntry(sessionId));
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => state.cleanup());

  it("reads a shared store's list, exact address and primary binding without caller-thread SQLite", async () => {
    const observer = observeParentSqlite();
    try {
      const result = await runGatewayConversationList({
        config: config(),
        agentId: "main",
        limit: 10,
      });
      expect(result.conversations).toMatchObject([{ channel: "reef", target: "reef:room" }]);
      const ref = result.conversations[0]!.conversationRef;
      const exact = await readConversation(scope(), ref);
      expect(exact).toMatchObject({ conversationRef: ref, sessionId, sessionKey, role: "primary" });
      expect(await resolveCurrentSessionPrimaryConversation(scope())).toEqual(exact);
      const missing = state.statePath("absent", "openclaw-agent.sqlite");
      expect(await listConversations({ agentId: "main", storePath: missing })).toEqual([]);
      expect(observer.counts).toEqual(emptySqliteCounts());
      await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      observer.restore();
    }
  });

  it("rechecks current route ownership after the worker reply is delayed", async () => {
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const readDatabase = historyWorker.withSessionHistoryWorkerDatabase;
    vi.spyOn(historyWorker, "withSessionHistoryWorkerDatabase").mockImplementation(
      (database, consume, lane) =>
        readDatabase(
          database,
          (owner) =>
            consume({
              ...owner,
              async readConversations(...args) {
                const rows = await owner.readConversations(...args);
                entered.resolve();
                await release.promise;
                return rows;
              },
            }),
          lane,
        ),
    );
    let current = config();
    const pending = runGatewayConversationList({
      config: current,
      readCurrentConfig: () => current,
      agentId: "main",
      limit: 10,
    });
    const outcome = pending.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Conversation read was not dispatched",
      );
      current = {
        ...current,
        bindings: [{ type: "route", agentId: "other", match: { channel: "reef" } }],
      };
      release.resolve();
      await expect(pending).resolves.toEqual({ conversations: [] });
    } finally {
      release.resolve();
      await outcome;
    }
  });

  it("keeps process-held incognito conversations with their memory owner", async () => {
    const memory = {
      agentId: "main",
      storePath: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
      sessionKey: "agent:main:dashboard:incognito-conversation-read",
      sessionId: "incognito-conversation-read",
    };
    await replaceSessionEntry(memory, conversationEntry(memory.sessionId));
    const worker = vi.spyOn(historyLane.pool, "run");
    const prepared = await prepareConversationRegistryScope({
      agentId: "main",
      config: { session: { store: memory.storePath } },
    });
    const rows = await listConversations(prepared);
    expect(rows).toMatchObject([{ sessionId: memory.sessionId, sessionKey: memory.sessionKey }]);
    expect(await resolveCurrentSessionPrimaryConversation(memory)).toEqual(rows[0]);
    expect(worker).not.toHaveBeenCalled();
    await expect(fs.stat(memory.storePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
